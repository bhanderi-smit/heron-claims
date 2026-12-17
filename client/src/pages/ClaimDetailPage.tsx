import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { ActiveViewersBar } from '../components/ActiveViewersBar';
import { ClaimCommentsSection } from '../components/ClaimCommentsSection';
import { ClaimPaymentsCard } from '../components/ClaimPaymentsCard';
import { ClaimWorkflowBar } from '../components/ClaimWorkflowBar';
import { useAuth } from '../context/AuthContext';
import { useClaimPresence, useClaimsSocket } from '../context/SocketContext';
import { ApiError, apiFetch, apiFetchBlob } from '../lib/api';
import {
  CLAIM_STATUS_LABELS,
  CLAIM_STATUS_STYLES,
  EXTRACTION_STATUS_LABELS,
  EXTRACTION_STATUS_STYLES,
  formatConfidenceMeta,
  formatDateTimeInTz,
  formatFileSize,
  formatSlaStatus,
  TYPE_OF_LOSS_LABELS,
  TYPE_OF_LOSS_OPTIONS,
} from '../lib/claims';
import { formatCurrencyAmount } from '../lib/timezones';
import type {
  ClaimDetailDto,
  ExtractedFieldResult,
  PaginatedPoliciesResponse,
  PolicyDto,
  TypeOfLoss,
} from '../types/api';

const MONEY_OR_EMPTY_RE = /^$|^\d+(?:\.\d{1,2})?$/;
const DATE_OR_EMPTY_RE = /^$|^\d{4}-\d{2}-\d{2}$/;

const claimReviewFormSchema = z.object({
  policyNumberValue: z.string().max(64),
  policyholderNameValue: z.string().max(200),
  incidentDate: z.string().regex(DATE_OR_EMPTY_RE, 'Use YYYY-MM-DD format or leave blank'),
  typeOfLoss: z.union([
    z.literal(''),
    z.enum(['WATER_DAMAGE', 'FIRE', 'THEFT', 'STORM', 'ACCIDENTAL_DAMAGE', 'OTHER']),
  ]),
  amountClaimed: z
    .string()
    .trim()
    .regex(MONEY_OR_EMPTY_RE, 'Enter a valid non-negative amount (up to 2 decimal places)'),
  description: z.string().max(10000),
});

type ClaimReviewFormValues = z.infer<typeof claimReviewFormSchema>;

function ConfidenceBadge<T>({ field }: { field: ExtractedFieldResult<T> | undefined }) {
  const meta = formatConfidenceMeta(field);
  if (!meta) return null;
  return (
    <span
      title={meta.tooltip}
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${meta.className}`}
    >
      {meta.label}
    </span>
  );
}

export function ClaimDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user, organisation } = useAuth();
  const queryClient = useQueryClient();

  const [selectedPolicyId, setSelectedPolicyId] = useState<string | null>(null);
  const [selectedPolicyPreview, setSelectedPolicyPreview] = useState<PolicyDto | null>(null);
  const [syncedPolicyId, setSyncedPolicyId] = useState<string | null>(null);
  const [policySearch, setPolicySearch] = useState('');
  const policyDirty = selectedPolicyId !== syncedPolicyId;

  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [showRawText, setShowRawText] = useState(false);
  const [activeTab, setActiveTab] = useState<'details' | 'history'>('details');
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Set<string>>(new Set());

  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictClaim, setConflictClaim] = useState<ClaimDetailDto | null>(null);
  const [lastSyncedVersion, setLastSyncedVersion] = useState<number | null>(null);
  const [extractionPendingApply, setExtractionPendingApply] = useState(false);

  const currency = organisation?.currency ?? 'GBP';
  const orgTimezone = organisation?.timezone ?? 'Europe/London';
  const displayTz = user?.timezone ?? orgTimezone;
  const canEditRole = user?.role === 'HANDLER' || user?.role === 'ADMIN';
  const { isConnected: isSocketConnected } = useClaimsSocket();

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['claim', id],
    enabled: Boolean(id),
    queryFn: () => apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${id}`),
    refetchInterval: (query) => {
      const status = query.state.data?.claim.extractionStatus;
      if (status !== 'PENDING' && status !== 'PROCESSING') return false;
      // Live Socket.IO delivers claim:extraction_completed instantaneously; keep a gentle fallback poll
      return isSocketConnected ? 5000 : 1500;
    },
  });

  const claim = data?.claim ?? null;
  const { viewers: activeViewers } = useClaimPresence(claim?.id, claim?.activeViewers);
  const isEditableState =
    claim !== null && (claim.status === 'REPORTED' || claim.status === 'INFORMATION_REQUESTED');
  const canEdit = canEditRole && isEditableState;

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = useForm<ClaimReviewFormValues>({
    resolver: zodResolver(claimReviewFormSchema),
    defaultValues: {
      policyNumberValue: '',
      policyholderNameValue: '',
      incidentDate: '',
      typeOfLoss: '',
      amountClaimed: '',
      description: '',
    },
  });

  const hydrateFormFromClaim = (c: ClaimDetailDto) => {
    reset({
      policyNumberValue: c.policyNumberValue ?? '',
      policyholderNameValue: c.policyholderNameValue ?? '',
      incidentDate: c.incidentDate ?? '',
      typeOfLoss: c.typeOfLoss ?? '',
      amountClaimed: c.amountClaimed ?? '',
      description: c.description ?? '',
    });
    setSelectedPolicyId(c.policyId);
    setSelectedPolicyPreview(c.policy);
    setSyncedPolicyId(c.policyId);
    setLastSyncedVersion(c.version);
    setExtractionPendingApply(false);
    setConflictClaim(null);
    setSaveError(null);
  };

  useEffect(() => {
    if (!claim) return;
    if (lastSyncedVersion === null) {
      hydrateFormFromClaim(claim);
      return;
    }
    if (claim.version !== lastSyncedVersion) {
      if (!isDirty && !policyDirty) {
        hydrateFormFromClaim(claim);
      } else {
        setExtractionPendingApply(true);
      }
    }
  }, [claim, lastSyncedVersion, isDirty, policyDirty]);

  // Authenticated PDF blob preview
  useEffect(() => {
    if (!id || !claim) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setPdfError(null);

    void apiFetchBlob(`/api/v1/claims/${id}/document`, { signal: controller.signal })
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        setPdfBlobUrl(objectUrl);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setPdfError(err instanceof Error ? err.message : 'Unable to load source PDF.');
      });

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [id, claim?.id]);

  // Policy search query for linking (when editable)
  const policySearchQuery = useQuery({
    queryKey: ['policies-selector', policySearch.trim()],
    enabled: canEdit,
    queryFn: () => {
      const params = new URLSearchParams({ limit: '20' });
      if (policySearch.trim()) params.set('q', policySearch.trim());
      return apiFetch<PaginatedPoliciesResponse>(`/api/v1/policies?${params.toString()}`);
    },
  });

  // Auto-suggest matching policy from extracted policyNumberValue when unlinked
  const extractedPolicyNumber = claim?.policyNumberValue?.trim() ?? '';
  const suggestedPolicyQuery = useQuery({
    queryKey: ['policies-suggested', extractedPolicyNumber],
    enabled: canEdit && !selectedPolicyId && extractedPolicyNumber.length >= 3,
    queryFn: () => {
      const params = new URLSearchParams({ q: extractedPolicyNumber, limit: '5' });
      return apiFetch<PaginatedPoliciesResponse>(`/api/v1/policies?${params.toString()}`);
    },
  });

  const suggestedPolicy =
    suggestedPolicyQuery.data?.data.find(
      (p) => p.policyNumber.toUpperCase() === extractedPolicyNumber.toUpperCase(),
    ) ?? suggestedPolicyQuery.data?.data[0] ?? null;

  const patchMutation = useMutation({
    mutationFn: (values: ClaimReviewFormValues) => {
      if (!claim) throw new Error('Claim not loaded');
      // Always send the version the form was hydrated from so background Socket.IO refetches
      // never silently bypass optimistic locking and overwrite another user's edits (E9).
      const baseVersion = lastSyncedVersion ?? claim.version;
      return apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}`, {
        method: 'PATCH',
        body: {
          expectedVersion: baseVersion,
          policyId: selectedPolicyId,
          policyNumberValue: values.policyNumberValue.trim() || null,
          policyholderNameValue: values.policyholderNameValue.trim() || null,
          incidentDate: values.incidentDate.trim() || null,
          typeOfLoss: (values.typeOfLoss || null) as TypeOfLoss | null,
          amountClaimed: values.amountClaimed.trim() || null,
          description: values.description.trim() || null,
        },
      });
    },
    onSuccess: (res) => {
      setSaveError(null);
      setConflictClaim(null);
      setSaveMessage('Claim changes saved.');
      queryClient.setQueryData(['claim', id], res);
      hydrateFormFromClaim(res.claim);
      void queryClient.invalidateQueries({ queryKey: ['claims'] });
    },
    onError: (err) => {
      setSaveMessage(null);
      if (err instanceof ApiError && err.status === 409 && err.code === 'VERSION_CONFLICT') {
        if (err.currentClaim) {
          setConflictClaim(err.currentClaim);
          setSaveError(null);
        } else {
          setConflictClaim(null);
          setSaveError(err.message);
        }
        return;
      }
      setSaveError(err instanceof ApiError ? err.message : 'Failed to save claim changes.');
    },
  });

  const retryExtractionMutation = useMutation({
    mutationFn: () => {
      if (!claim) throw new Error('Claim not loaded');
      return apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/retry-extraction`, {
        method: 'POST',
        body: { expectedVersion: claim.version },
      });
    },
    onSuccess: (res) => {
      setSaveError(null);
      setConflictClaim(null);
      setSaveMessage('PDF extraction re-queued. Fields will update automatically when ready.');
      queryClient.setQueryData(['claim', id], res);
      hydrateFormFromClaim(res.claim);
      void queryClient.invalidateQueries({ queryKey: ['claims'] });
      void queryClient.invalidateQueries({ queryKey: ['extraction-failures'] });
    },
    onError: (err) => {
      setSaveMessage(null);
      if (err instanceof ApiError && err.status === 409 && err.code === 'VERSION_CONFLICT') {
        if (err.currentClaim) {
          setConflictClaim(err.currentClaim);
          setSaveError(null);
          return;
        }
      }
      setSaveError(err instanceof ApiError ? err.message : 'Failed to retry PDF extraction.');
    },
  });

  const handleReloadConflict = () => {
    if (!conflictClaim) return;
    queryClient.setQueryData(['claim', id], { claim: conflictClaim });
    hydrateFormFromClaim(conflictClaim);
  };

  const handleDownloadPdf = () => {
    if (!pdfBlobUrl || !claim) return;
    const link = document.createElement('a');
    link.href = pdfBlobUrl;
    link.download = claim.sourcePdfFilename;
    link.click();
  };

  if (isLoading) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
        Loading claim details…
      </div>
    );
  }

  if (error || !claim) {
    return (
      <div className="space-y-4">
        <Link to="/claims" className="text-sm font-medium text-slate-600 hover:text-slate-900">
          ← Back to Claims
        </Link>
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-700">
          {error instanceof ApiError && error.status === 404
            ? 'Not found.'
            : error instanceof Error
              ? error.message
              : 'Unable to load claim.'}
        </div>
      </div>
    );
  }

  const isExtracting =
    claim.extractionStatus === 'PENDING' || claim.extractionStatus === 'PROCESSING';
  const hasNoEmbeddedText = claim.extractedFields?.warnings.includes('NO_EMBEDDED_TEXT') ?? false;
  const activePolicyCard = selectedPolicyId
    ? (selectedPolicyPreview ?? (claim.policy?.id === selectedPolicyId ? claim.policy : null))
    : null;
  const policyOptions = policySearchQuery.data?.data ?? [];
  const slaStatus = formatSlaStatus(
    claim.status,
    claim.acknowledgementDeadlineAt,
    claim.acknowledgedAt,
  );

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link to="/claims" className="text-xs font-medium text-slate-500 hover:text-slate-900">
            ← Back to Claims
          </Link>
          <div className="mt-1 flex flex-wrap items-center gap-2.5">
            <h1 className="font-mono text-2xl font-bold tracking-tight text-slate-900">
              {claim.claimReference}
            </h1>
            <span
              className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-semibold ${CLAIM_STATUS_STYLES[claim.status]}`}
            >
              {CLAIM_STATUS_LABELS[claim.status]}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${EXTRACTION_STATUS_STYLES[claim.extractionStatus]}`}
            >
              {isExtracting && (
                <svg
                  className="h-3 w-3 shrink-0 animate-spin"
                  viewBox="0 0 24 24"
                  fill="none"
                  aria-hidden="true"
                >
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
              )}
              {EXTRACTION_STATUS_LABELS[claim.extractionStatus]}
            </span>
            <span
              className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-semibold ${slaStatus.className}`}
            >
              {slaStatus.label}
            </span>
            <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-600">
              v{claim.version}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            Received {formatDateTimeInTz(claim.receivedAt, displayTz)} • SLA deadline{' '}
            {formatDateTimeInTz(claim.acknowledgementDeadlineAt, displayTz)} • {claim.sourcePdfFilename} (
            {formatFileSize(claim.sourcePdfSizeBytes)})
          </p>
        </div>

        <div className="flex items-center gap-2">
          {pdfBlobUrl && (
            <>
              <a
                href={pdfBlobUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Open PDF
              </a>
              <button
                type="button"
                onClick={handleDownloadPdf}
                className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                Download PDF
              </button>
            </>
          )}
        </div>
      </div>

      {/* Live Presence Bar */}
      <ActiveViewersBar
        viewers={activeViewers}
        currentUserId={user?.id}
        isConnected={isSocketConnected}
      />

      {/* Soft, Non-Blocking Possible Duplicate Claim Banner */}
      {claim.possibleDuplicates && claim.possibleDuplicates.length > 0 && (
        <div
          role="alert"
          className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex rounded-full bg-amber-200/80 px-2 py-0.5 text-[11px] font-bold tracking-wide text-amber-900 uppercase">
              Possible Duplicate
            </span>
            <span className="font-semibold">
              {claim.possibleDuplicates.length === 1
                ? '1 similar existing claim found in this organisation.'
                : `${claim.possibleDuplicates.length} similar existing claims found in this organisation.`}
            </span>
            <span className="text-xs text-amber-800">
              (Soft warning — workflow is not blocked. Verify before approving or paying to avoid duplicate payouts.)
            </span>
          </div>
          <ul className="mt-2 space-y-1 text-xs">
            {claim.possibleDuplicates.map((dup) => (
              <li key={dup.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Link
                  to={`/claims/${dup.id}`}
                  className="font-mono font-semibold text-amber-950 underline decoration-amber-500 underline-offset-2 hover:text-amber-800"
                >
                  {dup.claimReference}
                </Link>
                <span
                  className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${CLAIM_STATUS_STYLES[dup.status]}`}
                >
                  {CLAIM_STATUS_LABELS[dup.status]}
                </span>
                {dup.policyNumber && <span className="font-mono text-amber-900">Policy {dup.policyNumber}</span>}
                {dup.amountClaimed && (
                  <span className="font-medium text-amber-900">
                    {formatCurrencyAmount(dup.amountClaimed, currency)}
                  </span>
                )}
                <span className="text-amber-800">
                  Received {formatDateTimeInTz(dup.receivedAt, displayTz)} •{' '}
                  {dup.matchReason === 'POLICY_INCIDENT_AMOUNT'
                    ? 'Same policy, incident date & amount'
                    : 'Identical PDF uploaded within 24h'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Overdue SLA Warning Banner */}
      {claim.isOverdue && (
        <div
          role="alert"
          className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          <strong>Acknowledgement SLA Overdue ({slaStatus.label}):</strong> This claim passed its acknowledgement
          deadline ({formatDateTimeInTz(claim.acknowledgementDeadlineAt, displayTz)}). Link a policy and acknowledge it
          promptly.
        </div>
      )}

      {/* Extraction Status Banners */}
      {isExtracting && (
        <div
          role="status"
          className="flex items-center gap-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900"
        >
          <svg
            className="h-4 w-4 shrink-0 animate-spin text-blue-700"
            viewBox="0 0 24 24"
            fill="none"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
            />
          </svg>
          <span>
            Local PDF extraction is currently{' '}
            <strong>{claim.extractionStatus === 'PENDING' ? 'queued' : 'running'}</strong>. Extracted fields and
            confidence scores will appear automatically when ready.
          </span>
        </div>
      )}

      {/* Sticky Live-Update & 409 Optimistic Concurrency Banner (stays visible while scrolled) */}
      {conflictClaim ? (
        <div
          role="alert"
          className="sticky top-[4.5rem] z-30 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 shadow-md ring-1 ring-amber-400/40"
        >
          <div>
            <strong>Version conflict detected:</strong> Another user updated this claim to v{conflictClaim.version}.
            Reload the latest changes before saving.
          </div>
          <button
            type="button"
            onClick={handleReloadConflict}
            className="cursor-pointer rounded-md bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800"
          >
            Reload Latest Changes
          </button>
        </div>
      ) : (
        extractionPendingApply && (
          <div
            role="status"
            className="sticky top-[4.5rem] z-30 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm text-indigo-900 shadow-md ring-1 ring-indigo-300/50"
          >
            <span>
              <strong>Newer version available (v{claim.version}):</strong> Another user updated this claim while you
              have unsaved edits.
            </span>
            <button
              type="button"
              onClick={() => hydrateFormFromClaim(claim)}
              className="cursor-pointer rounded-md bg-indigo-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-800"
            >
              Load Latest Values
            </button>
          </div>
        )
      )}

      {hasNoEmbeddedText && (
        <div
          role="alert"
          className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          <strong>Scanned or image-only PDF detected (NO_EMBEDDED_TEXT):</strong> No embedded text was found in this
          document. Review the PDF preview on the left and enter claim details manually.
        </div>
      )}

      {claim.extractionStatus === 'FAILED' && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
        >
          <div>
            <strong>Automatic extraction failed:</strong> {claim.extractionError ?? 'Unable to read PDF text.'} You
            can still enter the claim details manually below.
          </div>
          {user?.role === 'ADMIN' && (
            <button
              type="button"
              disabled={retryExtractionMutation.isPending}
              onClick={() => retryExtractionMutation.mutate()}
              className="cursor-pointer rounded-md bg-red-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-900 disabled:opacity-50"
            >
              {retryExtractionMutation.isPending ? 'Retrying…' : 'Retry Extraction'}
            </button>
          )}
        </div>
      )}

      {/* Workflow Actions Bar, Approval Progress, Financials & Info-Request Thread */}
      <ClaimWorkflowBar
        claim={claim}
        user={user}
        currency={currency}
        displayTz={displayTz}
        hasUnsavedReviewEdits={isDirty || policyDirty}
        onClaimUpdated={(updatedClaim) => {
          setConflictClaim(null);
          setSaveError(null);
          queryClient.setQueryData(['claim', id], { claim: updatedClaim });
          hydrateFormFromClaim(updatedClaim);
          void queryClient.invalidateQueries({ queryKey: ['claims'] });
        }}
        onVersionConflict={(latestClaim, message) => {
          if (latestClaim) {
            setConflictClaim(latestClaim);
            setSaveError(null);
          } else {
            setConflictClaim(null);
            setSaveError(message);
          }
        }}
      />

      {/* Payments Ledger & Zero-Payable Settle Card (APPROVED / PARTLY_PAID / SETTLED) */}
      {(claim.status === 'APPROVED' ||
        claim.status === 'PARTLY_PAID' ||
        claim.status === 'SETTLED') && (
        <ClaimPaymentsCard
          claim={claim}
          user={user}
          currency={currency}
          orgTimezone={orgTimezone}
          displayTz={displayTz}
          onClaimUpdated={(updatedClaim) => {
            setConflictClaim(null);
            setSaveError(null);
            queryClient.setQueryData(['claim', id], { claim: updatedClaim });
            hydrateFormFromClaim(updatedClaim);
            void queryClient.invalidateQueries({ queryKey: ['claims'] });
          }}
          onVersionConflict={(latestClaim, message) => {
            setConflictClaim(latestClaim);
            setSaveError(message);
          }}
        />
      )}

      {/* Comments & @mentions Section (DEF-5) */}
      <ClaimCommentsSection
        claimId={claim.id}
        comments={claim.comments}
        displayTz={displayTz}
        onCommentAdded={(newComment) => {
          queryClient.setQueryData<{ claim: ClaimDetailDto } | undefined>(
            ['claim', id],
            (prev) => {
              if (!prev) return prev;
              if (prev.claim.comments.some((c) => c.id === newComment.id)) {
                return prev;
              }
              return {
                claim: {
                  ...prev.claim,
                  comments: [...prev.claim.comments, newComment],
                },
              };
            },
          );
          void queryClient.invalidateQueries({ queryKey: ['claim', id] });
        }}
      />

      {/* Workspace Tabs: Review & Details vs. Sanitized Claim History */}
      <div className="border-b border-slate-200">
        <nav className="-mb-px flex items-center gap-6" aria-label="Claim sections">
          <button
            type="button"
            onClick={() => setActiveTab('details')}
            className={`cursor-pointer border-b-2 pb-2.5 text-sm font-semibold transition ${
              activeTab === 'details'
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700'
            }`}
          >
            Review &amp; Details
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('history')}
            className={`cursor-pointer border-b-2 pb-2.5 text-sm font-semibold transition ${
              activeTab === 'history'
                ? 'border-slate-900 text-slate-900'
                : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700'
            }`}
          >
            History ({claim.history.length})
          </button>
        </nav>
      </div>

      {activeTab === 'history' ? (
        <section
          aria-label="Claim Activity History"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900">Claim Activity History</h2>
              <p className="text-xs text-slate-500">
                Sanitized claim-level audit trail (status transitions, edits, approvals, and payments).
              </p>
            </div>
            {user?.role === 'ADMIN' && (
              <Link
                to={`/admin/audit-logs`}
                className="text-xs font-semibold text-sky-700 hover:underline"
              >
                Open Full Organisation Audit Log →
              </Link>
            )}
          </div>

          {claim.history.length === 0 ? (
            <p className="mt-4 text-xs text-slate-500">No activity recorded yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-slate-100 text-xs">
              {claim.history.map((entry) => {
                const isExpanded = expandedHistoryIds.has(entry.id);
                const actorLabel =
                  entry.actorType === 'SYSTEM'
                    ? 'System'
                    : entry.actorType === 'API_KEY'
                      ? `API Key: ${entry.actorApiKeyName ?? 'Partner Key'}${
                          entry.actorApiKeyPrefix ? ` (${entry.actorApiKeyPrefix}…)` : ''
                        }`
                      : (entry.actorUserName ?? 'User');

                return (
                  <li key={entry.id} className="py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono font-semibold text-slate-800">
                          {entry.action}
                        </span>
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                            entry.actorType === 'API_KEY'
                              ? 'border-indigo-200 bg-indigo-50 text-indigo-800'
                              : entry.actorType === 'SYSTEM'
                                ? 'border-slate-200 bg-slate-100 text-slate-700'
                                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          }`}
                        >
                          {entry.actorType}
                        </span>
                        <span className="text-slate-600">{actorLabel}</span>
                      </div>

                      <div className="flex items-center gap-3">
                        <span className="text-slate-400">
                          {formatDateTimeInTz(entry.createdAt, displayTz)}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setExpandedHistoryIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(entry.id)) {
                                next.delete(entry.id);
                              } else {
                                next.add(entry.id);
                              }
                              return next;
                            });
                          }}
                          className="cursor-pointer rounded-md border border-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
                        >
                          {isExpanded ? 'Hide Diff' : 'Details'}
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <pre className="mt-2.5 max-h-56 overflow-auto rounded-lg border border-slate-200 bg-slate-50 p-3 font-mono text-[11px] text-slate-800">
                        {JSON.stringify(entry.changes, null, 2)}
                      </pre>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ) : (
        /* Main Two-Column Review Workspace */
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left Column: Source PDF Preview & Raw Extracted Text */}
        <section className="space-y-4 lg:col-span-5" aria-label="Source PDF Document">
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
            <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-2.5">
              <h2 className="text-sm font-semibold text-slate-900">Source PDF</h2>
              <span className="text-xs text-slate-500">
                {claim.extractedFields?.meta.pageCount
                  ? `${claim.extractedFields.meta.pageCount} page(s)`
                  : 'PDF'}
              </span>
            </div>

            {pdfError ? (
              <div className="p-6 text-sm text-red-700">{pdfError}</div>
            ) : pdfBlobUrl ? (
              <iframe
                title={`PDF preview for ${claim.claimReference}`}
                src={pdfBlobUrl}
                className="h-[560px] w-full bg-slate-100"
              />
            ) : (
              <div className="flex h-[560px] items-center justify-center text-sm text-slate-500">
                Loading PDF preview…
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
            <button
              type="button"
              onClick={() => setShowRawText((prev) => !prev)}
              className="flex w-full cursor-pointer items-center justify-between text-left text-xs font-semibold text-slate-700"
            >
              <span>Raw Extracted Text ({claim.extractedText ? `${claim.extractedText.length} chars` : 'none'})</span>
              <span className="text-slate-400">{showRawText ? 'Hide' : 'Show'}</span>
            </button>
            {showRawText && (
              <pre className="mt-3 max-h-56 overflow-auto rounded-lg bg-slate-50 p-3 font-mono text-xs whitespace-pre-wrap text-slate-700">
                {claim.extractedText && claim.extractedText.length > 0
                  ? claim.extractedText
                  : '(No embedded text extracted)'}
              </pre>
            )}
          </div>
        </section>

        {/* Right Column: Policy Link & Editable Extracted Fields */}
        <section className="space-y-6 lg:col-span-7" aria-label="Claim Review Form">
          {/* Policy Link Card */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Linked Policy</h2>
                <p className="text-xs text-slate-500">
                  {canEdit
                    ? 'Link or change the policy while the claim is Reported or Information Requested.'
                    : 'Policy link is locked in the current state or for your role.'}
                </p>
              </div>
              {canEdit && selectedPolicyId && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedPolicyId(null);
                    setSelectedPolicyPreview(null);
                  }}
                  className="cursor-pointer rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  Unlink Policy
                </button>
              )}
            </div>

            {activePolicyCard ? (
              <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-emerald-200 bg-emerald-50/50 p-3.5 text-xs sm:grid-cols-3">
                <div>
                  <dt className="text-slate-500">Policy Number</dt>
                  <dd className="mt-0.5 font-mono font-semibold text-slate-900">
                    {activePolicyCard.policyNumber}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Policyholder</dt>
                  <dd className="mt-0.5 font-medium text-slate-900">{activePolicyCard.policyholderName}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Date of Birth</dt>
                  <dd className="mt-0.5 font-mono text-slate-900">
                    {activePolicyCard.policyholderDob ?? (
                      <span title="Write-only for Handler role" className="text-slate-500">
                        {activePolicyCard.policyholderDobMasked}
                      </span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Cover Type</dt>
                  <dd className="mt-0.5 font-semibold text-slate-800">{activePolicyCard.coverType}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Policy Excess</dt>
                  <dd className="mt-0.5 font-semibold text-slate-800">
                    {formatCurrencyAmount(activePolicyCard.excessAmount, currency)}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-500">Link Status</dt>
                  <dd className="mt-0.5 font-semibold text-emerald-700">
                    {selectedPolicyId === claim.policyId ? 'Saved' : 'Pending save'}
                  </dd>
                </div>
              </dl>
            ) : policyDirty ? (
              <div className="mt-3 rounded-lg border border-dashed border-amber-300 bg-amber-50 px-3.5 py-3 text-xs text-amber-900">
                Policy unlink pending save. Click <strong>Save Claim Review</strong> to unlink, or{' '}
                <strong>Reset</strong> to restore the saved policy.
              </div>
            ) : (
              <div className="mt-3 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3.5 py-3 text-xs text-slate-600">
                No policy linked yet. A linked policy is required before acknowledging this claim.
              </div>
            )}

            {/* One-click suggested match based on extracted policy number */}
            {canEdit && !selectedPolicyId && suggestedPolicy && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs text-sky-900">
                <span>
                  Suggested policy match:{' '}
                  <strong className="font-mono">{suggestedPolicy.policyNumber}</strong> —{' '}
                  {suggestedPolicy.policyholderName} ({suggestedPolicy.coverType}, excess{' '}
                  {formatCurrencyAmount(suggestedPolicy.excessAmount, currency)})
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedPolicyId(suggestedPolicy.id);
                    setSelectedPolicyPreview(suggestedPolicy);
                  }}
                  className="cursor-pointer rounded-md bg-sky-900 px-2.5 py-1 font-semibold text-white hover:bg-sky-800"
                >
                  Select Match
                </button>
              </div>
            )}

            {canEdit && (
              <div className="mt-4 space-y-2">
                <label htmlFor="claim-policy-search" className="block text-xs font-medium text-slate-700">
                  Search &amp; select policy in organisation
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    id="claim-policy-search"
                    type="search"
                    value={policySearch}
                    onChange={(e) => setPolicySearch(e.target.value)}
                    placeholder="Filter policies by number or name…"
                    className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm sm:max-w-xs"
                  />
                  <select
                    aria-label="Select linked policy"
                    value={selectedPolicyId ?? ''}
                    onChange={(e) => {
                      const nextId = e.target.value || null;
                      setSelectedPolicyId(nextId);
                      const found =
                        policyOptions.find((p) => p.id === nextId) ??
                        (claim.policy?.id === nextId ? claim.policy : null);
                      setSelectedPolicyPreview(found);
                    }}
                    className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
                  >
                    <option value="">— No linked policy —</option>
                    {activePolicyCard &&
                      !policyOptions.some((p) => p.id === activePolicyCard.id) && (
                        <option value={activePolicyCard.id}>
                          {activePolicyCard.policyNumber} — {activePolicyCard.policyholderName} (
                          {activePolicyCard.coverType})
                        </option>
                      )}
                    {policyOptions.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.policyNumber} — {p.policyholderName} ({p.coverType}, excess{' '}
                        {formatCurrencyAmount(p.excessAmount, currency)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}
          </div>

          {/* Extracted Fields Form */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Extracted Claim Details</h2>
                <p className="text-xs text-slate-500">
                  Verify extracted fields against the source PDF. Low or inferred confidence fields are highlighted.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSaveError(null);
                  setSaveMessage(null);
                  void refetch().then((res) => {
                    if (res.data?.claim) {
                      hydrateFormFromClaim(res.data.claim);
                    }
                  });
                }}
                className="cursor-pointer rounded-md border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                Refresh
              </button>
            </div>

            {saveMessage && (
              <div
                role="status"
                className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
              >
                {saveMessage}
              </div>
            )}
            {saveError && !conflictClaim && (
              <div
                role="alert"
                className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
              >
                {saveError}
              </div>
            )}

            {isExtracting ? (
              <div role="status" aria-live="polite" className="space-y-5 py-2">
                <div className="flex items-center gap-3 rounded-lg border border-blue-100 bg-blue-50/70 px-4 py-3">
                  <svg
                    className="h-5 w-5 shrink-0 animate-spin text-blue-700"
                    viewBox="0 0 24 24"
                    fill="none"
                    aria-hidden="true"
                  >
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                    />
                  </svg>
                  <div>
                    <p className="text-sm font-semibold text-blue-950">
                      {claim.extractionStatus === 'PENDING'
                        ? 'Queued for PDF text extraction…'
                        : 'Extracting claim details from PDF…'}
                    </p>
                    <p className="text-xs text-blue-800">
                      Fields and confidence scores will populate automatically once reading completes.
                    </p>
                  </div>
                </div>

                <div className="grid animate-pulse grid-cols-1 gap-4 sm:grid-cols-2" aria-hidden="true">
                  <div className="space-y-2">
                    <div className="h-3.5 w-32 rounded bg-slate-200" />
                    <div className="h-9 w-full rounded-lg bg-slate-100" />
                  </div>
                  <div className="space-y-2">
                    <div className="h-3.5 w-28 rounded bg-slate-200" />
                    <div className="h-9 w-full rounded-lg bg-slate-100" />
                  </div>
                  <div className="space-y-2">
                    <div className="h-3.5 w-24 rounded bg-slate-200" />
                    <div className="h-9 w-full rounded-lg bg-slate-100" />
                  </div>
                  <div className="space-y-2">
                    <div className="h-3.5 w-24 rounded bg-slate-200" />
                    <div className="h-9 w-full rounded-lg bg-slate-100" />
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <div className="h-3.5 w-32 rounded bg-slate-200" />
                    <div className="h-9 w-full rounded-lg bg-slate-100" />
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <div className="h-3.5 w-36 rounded bg-slate-200" />
                    <div className="h-24 w-full rounded-lg bg-slate-100" />
                  </div>
                </div>
              </div>
            ) : (
            <form
              onSubmit={(e) =>
                void handleSubmit((values) => {
                  setSaveError(null);
                  setSaveMessage(null);
                  patchMutation.mutate(values);
                })(e)
              }
              className="space-y-4"
              noValidate
            >
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="claim-policy-number" className="text-xs font-medium text-slate-700">
                      Extracted Policy Number
                    </label>
                    <ConfidenceBadge field={claim.extractedFields?.policyNumber} />
                  </div>
                  <input
                    id="claim-policy-number"
                    type="text"
                    disabled={!canEdit}
                    placeholder="e.g. HH-3318402"
                    className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm disabled:bg-slate-50 disabled:text-slate-600"
                    {...register('policyNumberValue')}
                  />
                  {errors.policyNumberValue && (
                    <p className="mt-1 text-xs text-red-600">{errors.policyNumberValue.message}</p>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="claim-policyholder-name" className="text-xs font-medium text-slate-700">
                      Policyholder Name
                    </label>
                    <ConfidenceBadge field={claim.extractedFields?.policyholderName} />
                  </div>
                  <input
                    id="claim-policyholder-name"
                    type="text"
                    disabled={!canEdit}
                    placeholder="Full name"
                    className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50 disabled:text-slate-600"
                    {...register('policyholderNameValue')}
                  />
                  {errors.policyholderNameValue && (
                    <p className="mt-1 text-xs text-red-600">{errors.policyholderNameValue.message}</p>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="claim-incident-date" className="text-xs font-medium text-slate-700">
                      Date of Incident
                    </label>
                    <ConfidenceBadge field={claim.extractedFields?.dateOfIncident} />
                  </div>
                  <input
                    id="claim-incident-date"
                    type="date"
                    disabled={!canEdit}
                    className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50 disabled:text-slate-600"
                    {...register('incidentDate')}
                  />
                  {errors.incidentDate && (
                    <p className="mt-1 text-xs text-red-600">{errors.incidentDate.message}</p>
                  )}
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="claim-type-of-loss" className="text-xs font-medium text-slate-700">
                      Type of Loss
                    </label>
                    <ConfidenceBadge field={claim.extractedFields?.typeOfLoss} />
                  </div>
                  <select
                    id="claim-type-of-loss"
                    disabled={!canEdit}
                    className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-50 disabled:text-slate-600"
                    {...register('typeOfLoss')}
                  >
                    <option value="">— Select type of loss —</option>
                    {TYPE_OF_LOSS_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {TYPE_OF_LOSS_LABELS[opt]}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-2">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="claim-amount-claimed" className="text-xs font-medium text-slate-700">
                      Amount Claimed ({currency})
                    </label>
                    <ConfidenceBadge field={claim.extractedFields?.amountClaimed} />
                  </div>
                  <input
                    id="claim-amount-claimed"
                    type="text"
                    inputMode="decimal"
                    disabled={!canEdit}
                    placeholder="0.00"
                    className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50 disabled:text-slate-600"
                    {...register('amountClaimed')}
                  />
                  {errors.amountClaimed && (
                    <p className="mt-1 text-xs text-red-600">{errors.amountClaimed.message}</p>
                  )}
                </div>

                <div className="sm:col-span-2">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="claim-description" className="text-xs font-medium text-slate-700">
                      Incident Description
                    </label>
                    <ConfidenceBadge field={claim.extractedFields?.description} />
                  </div>
                  <textarea
                    id="claim-description"
                    rows={4}
                    disabled={!canEdit}
                    placeholder="Summary of what happened…"
                    className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50 disabled:text-slate-600"
                    {...register('description')}
                  />
                  {errors.description && (
                    <p className="mt-1 text-xs text-red-600">{errors.description.message}</p>
                  )}
                </div>
              </div>

              {canEdit && (
                <div className="space-y-3 border-t border-slate-100 pt-4">
                  {conflictClaim ? (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
                    >
                      <span>
                        <strong>Version conflict:</strong> Another user saved v{conflictClaim.version}. Reload the
                        latest changes before saving.
                      </span>
                      <button
                        type="button"
                        onClick={handleReloadConflict}
                        className="cursor-pointer rounded-md bg-amber-900 px-2.5 py-1 font-semibold text-white hover:bg-amber-800"
                      >
                        Reload Latest Changes
                      </button>
                    </div>
                  ) : (
                    extractionPendingApply && (
                      <div
                        role="status"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900"
                      >
                        <span>
                          <strong>Newer version (v{claim.version}) saved:</strong> Load the latest values to avoid a
                          save conflict.
                        </span>
                        <button
                          type="button"
                          onClick={() => hydrateFormFromClaim(claim)}
                          className="cursor-pointer rounded-md bg-indigo-900 px-2.5 py-1 font-semibold text-white hover:bg-indigo-800"
                        >
                          Load Latest Values
                        </button>
                      </div>
                    )
                  )}

                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => hydrateFormFromClaim(claim)}
                      disabled={(!isDirty && !policyDirty) || patchMutation.isPending}
                      className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Reset
                    </button>
                    <button
                      type="submit"
                      disabled={(!isDirty && !policyDirty) || patchMutation.isPending}
                      className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {patchMutation.isPending ? 'Saving…' : 'Save Claim Review'}
                    </button>
                  </div>
                </div>
              )}
            </form>
            )}
          </div>

          {/* Recent Activity Preview with jump to History tab */}
          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Recent Claim Activity</h2>
              {claim.history.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveTab('history')}
                  className="cursor-pointer text-xs font-semibold text-sky-700 hover:underline"
                >
                  View Full History ({claim.history.length}) →
                </button>
              )}
            </div>
            {claim.history.length === 0 ? (
              <p className="mt-2 text-xs text-slate-500">No activity recorded yet.</p>
            ) : (
              <ul className="mt-3 divide-y divide-slate-100 text-xs">
                {claim.history.slice(0, 5).map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <div>
                      <span className="font-mono font-semibold text-slate-800">{entry.action}</span>
                      <span className="ml-2 text-slate-500">
                        by{' '}
                        {entry.actorType === 'SYSTEM'
                          ? 'System'
                          : entry.actorType === 'API_KEY'
                            ? `API Key: ${entry.actorApiKeyName ?? 'Partner Key'}`
                            : (entry.actorUserName ?? entry.actorType)}
                      </span>
                    </div>
                    <span className="text-slate-400">
                      {formatDateTimeInTz(entry.createdAt, displayTz)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      </div>
      )}
    </div>
  );
}
