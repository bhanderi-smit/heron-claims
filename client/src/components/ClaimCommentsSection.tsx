import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import {
  COMMENT_TYPE_LABELS,
  COMMENT_TYPE_STYLES,
  formatDateTimeInTz,
} from '../lib/claims';
import type {
  ClaimCommentDto,
  ClaimCommentMentionDto,
  ExcludedMentionDto,
  MentionableUserDto,
} from '../types/api';

interface ClaimCommentsSectionProps {
  claimId: string;
  comments: ClaimCommentDto[];
  displayTz: string;
  onCommentAdded: (comment: ClaimCommentDto) => void;
}

interface ActiveMentionQuery {
  start: number;
  end: number;
  query: string;
}

function detectActiveMention(text: string, caret: number): ActiveMentionQuery | null {
  const before = text.slice(0, caret);
  // Look backward for an '@' preceded by start-of-string or whitespace/punctuation
  const match = /(?:^|[\s([{"'])@([^\n@]{0,60})$/.exec(before);
  if (!match) {
    return null;
  }
  const query = match[1] ?? '';
  // Don't trigger autocomplete if user already typed two consecutive spaces after @
  if (/\s{2,}/.test(query)) {
    return null;
  }
  const atPos = caret - query.length - 1;
  return {
    start: atPos,
    end: caret,
    query,
  };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Safely renders comment text with highlighted `@mention` badges using React nodes (zero raw HTML).
 */
function renderCommentBodyWithMentions(
  body: string,
  mentions: ReadonlyArray<ClaimCommentMentionDto>,
): ReactNode {
  if (!mentions || mentions.length === 0) {
    return body;
  }

  const tokens = Array.from(
    new Set(
      mentions.flatMap((m) => [
        `@${m.fullName}`,
        `@${m.email}`,
      ]),
    ),
  )
    .filter((t) => t.length > 1)
    .sort((a, b) => b.length - a.length);

  if (tokens.length === 0) {
    return body;
  }

  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'gi');
  const parts = body.split(pattern);

  return parts.map((part, idx) => {
    const isMention = tokens.some((t) => t.toLowerCase() === part.toLowerCase());
    if (isMention) {
      return (
        <span
          key={idx}
          className="inline-flex items-center rounded bg-sky-100 px-1 py-0.2 font-semibold text-sky-900"
        >
          {part}
        </span>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function ClaimCommentsSection({
  claimId,
  comments,
  displayTz,
  onCommentAdded,
}: ClaimCommentsSectionProps) {
  const [body, setBody] = useState('');
  const [selectedMentions, setSelectedMentions] = useState<MentionableUserDto[]>([]);
  const [activeMention, setActiveMention] = useState<ActiveMentionQuery | null>(null);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [excludedWarning, setExcludedWarning] = useState<ExcludedMentionDto[]>([]);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!submitNotice) return;
    const timer = window.setTimeout(() => setSubmitNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [submitNotice]);

  // Preload claim-scoped mentionable teammates (keeps /api/v1/users ADMIN-only)
  const mentionableQuery = useQuery({
    queryKey: ['claim-mentionable-users', claimId, activeMention?.query.trim() ?? ''],
    enabled: Boolean(claimId) && activeMention !== null,
    staleTime: 15_000,
    queryFn: () => {
      const q = activeMention?.query.trim() ?? '';
      const params = q ? `?q=${encodeURIComponent(q)}` : '';
      return apiFetch<{ data: MentionableUserDto[] }>(
        `/api/v1/claims/${claimId}/mentionable-users${params}`,
      );
    },
  });

  const suggestions = mentionableQuery.data?.data ?? [];
  const selectableSuggestions = useMemo(
    () => suggestions.filter((u) => u.canViewClaim),
    [suggestions],
  );

  useEffect(() => {
    setHighlightedIdx(0);
  }, [activeMention?.query, suggestions.length]);

  const addCommentMutation = useMutation({
    mutationFn: () => {
      const mentionedUserIds = selectedMentions
        .filter((u) => u.canViewClaim)
        .map((u) => u.id);
      return apiFetch<{
        comment: ClaimCommentDto;
        excludedMentions: ExcludedMentionDto[];
      }>(`/api/v1/claims/${claimId}/comments`, {
        method: 'POST',
        body: {
          body: body.trim(),
          mentionedUserIds,
        },
      });
    },
    onSuccess: (res) => {
      setBody('');
      setSelectedMentions([]);
      setActiveMention(null);
      setSubmitError(null);
      setExcludedWarning(res.excludedMentions ?? []);

      const mentionCount = res.comment.mentions?.length ?? 0;
      setSubmitNotice(
        mentionCount > 0
          ? `Note posted (${mentionCount} colleague${mentionCount === 1 ? '' : 's'} mentioned).`
          : 'Note posted.',
      );
      onCommentAdded(res.comment);
    },
    onError: (err) => {
      setSubmitNotice(null);
      setSubmitError(err instanceof ApiError ? err.message : 'Failed to post comment.');
    },
  });

  const handleSelectMention = (candidate: MentionableUserDto) => {
    if (!candidate.canViewClaim || !activeMention) {
      return;
    }

    const before = body.slice(0, activeMention.start);
    const after = body.slice(activeMention.end);
    const inserted = `@${candidate.fullName} `;
    const nextBody = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;

    setBody(nextBody);
    setSelectedMentions((prev) =>
      prev.some((u) => u.id === candidate.id) ? prev : [...prev, candidate],
    );
    setActiveMention(null);

    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const handleTextareaChange = (nextVal: string, caretPos: number) => {
    setBody(nextVal);
    // Keep selectedMentions synced if user deletes the inserted @Full Name from text
    setSelectedMentions((prev) =>
      prev.filter(
        (u) =>
          nextVal.toLowerCase().includes(`@${u.fullName.toLowerCase()}`) ||
          nextVal.toLowerCase().includes(`@${u.email.toLowerCase()}`),
      ),
    );
    setActiveMention(detectActiveMention(nextVal, caretPos));
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!activeMention || selectableSuggestions.length === 0) {
      if (activeMention && e.key === 'Escape') {
        e.preventDefault();
        setActiveMention(null);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev + 1) % selectableSuggestions.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIdx(
        (prev) => (prev - 1 + selectableSuggestions.length) % selectableSuggestions.length,
      );
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      const target = selectableSuggestions[highlightedIdx];
      if (target) {
        e.preventDefault();
        handleSelectMention(target);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setActiveMention(null);
    }
  };

  return (
    <section
      aria-label="Claim Comments and Mentions"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Comments &amp; Notes ({comments.length})
          </h2>
          <p className="text-xs text-slate-500">
            Internal notes and workflow requests. Type <code className="rounded bg-slate-100 px-1">@</code> to mention a teammate and notify them by email.
          </p>
        </div>
      </div>

      {/* Existing Comments Thread */}
      {comments.length === 0 ? (
        <p className="mt-3 rounded-lg border border-dashed border-slate-200 bg-slate-50/70 px-3.5 py-3 text-xs text-slate-500">
          No comments or notes on this claim yet. Start a discussion below.
        </p>
      ) : (
        <ul className="mt-3 space-y-2.5">
          {comments.map((c) => {
            const mentions = c.mentions ?? [];
            return (
              <li
                key={c.id}
                className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${COMMENT_TYPE_STYLES[c.commentType]}`}
                    >
                      {COMMENT_TYPE_LABELS[c.commentType]}
                    </span>
                    <span className="font-semibold text-slate-900">{c.authorName}</span>
                    <span className="text-slate-500">({c.authorRole})</span>
                  </div>
                  <span className="text-slate-500">
                    {formatDateTimeInTz(c.createdAt, displayTz)}
                  </span>
                </div>
                <p className="mt-1.5 whitespace-pre-wrap text-slate-800">
                  {renderCommentBodyWithMentions(c.body, mentions)}
                </p>
                {mentions.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                    <span>Mentioned:</span>
                    {mentions.map((m) => (
                      <span
                        key={m.userId}
                        title={`${m.email} (${m.role})`}
                        className="inline-flex items-center rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-semibold text-sky-800"
                      >
                        @{m.fullName}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* Notices & Warnings */}
      {submitNotice && (
        <div
          role="status"
          className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800"
        >
          <span>{submitNotice}</span>
          <button
            type="button"
            onClick={() => setSubmitNotice(null)}
            className="cursor-pointer rounded px-1 text-emerald-700 hover:bg-emerald-100"
            aria-label="Dismiss notice"
          >
            ✕
          </button>
        </div>
      )}

      {excludedWarning.length > 0 && (
        <div
          role="alert"
          className="mt-3 flex items-start justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          <div>
            <strong>Mention email skipped for restricted user(s):</strong>{' '}
            {excludedWarning.map((u) => `${u.fullName} (${u.role})`).join(', ')} do not currently
            have visibility to this claim, so no notification email was sent.
          </div>
          <button
            type="button"
            onClick={() => setExcludedWarning([])}
            className="cursor-pointer rounded px-1 text-amber-800 hover:bg-amber-100"
            aria-label="Dismiss warning"
          >
            ✕
          </button>
        </div>
      )}

      {submitError && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {submitError}
        </div>
      )}

      {/* New Note Composer with @mention Autocomplete */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!body.trim() || addCommentMutation.isPending) return;
          setSubmitError(null);
          setExcludedWarning([]);
          addCommentMutation.mutate();
        }}
        className="mt-4 space-y-2.5 border-t border-slate-100 pt-4"
      >
        <div className="relative">
          <label htmlFor="claim-comment-composer" className="sr-only">
            Add internal comment
          </label>
          <textarea
            ref={textareaRef}
            id="claim-comment-composer"
            rows={3}
            maxLength={4000}
            value={body}
            onChange={(e) =>
              handleTextareaChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
            }
            onClick={(e) => {
              const target = e.currentTarget;
              setActiveMention(detectActiveMention(target.value, target.selectionStart ?? target.value.length));
            }}
            onKeyUp={(e) => {
              if (['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)) return;
              const target = e.currentTarget;
              setActiveMention(detectActiveMention(target.value, target.selectionStart ?? target.value.length));
            }}
            onKeyDown={handleKeyDown}
            placeholder="Write a note… Type @ to mention a colleague (e.g. @Sarah Bennett)"
            className="block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-500 focus:outline-none"
          />

          {/* @mention Autocomplete Dropdown */}
          {activeMention !== null && (
            <div
              role="listbox"
              aria-label="Mentionable colleagues"
              className="absolute left-0 z-30 mt-1 max-h-56 w-full max-w-md overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg"
            >
              {mentionableQuery.isLoading ? (
                <div className="px-3 py-2 text-xs text-slate-500">Searching colleagues…</div>
              ) : suggestions.length === 0 ? (
                <div className="px-3 py-2 text-xs text-slate-500">
                  No matching colleagues found in this organisation.
                </div>
              ) : (
                suggestions.map((u) => {
                  const selectableIndex = selectableSuggestions.findIndex((s) => s.id === u.id);
                  const isHighlighted = u.canViewClaim && selectableIndex === highlightedIdx;
                  return (
                    <button
                      key={u.id}
                      type="button"
                      role="option"
                      aria-selected={isHighlighted}
                      disabled={!u.canViewClaim}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleSelectMention(u);
                      }}
                      className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs transition ${
                        !u.canViewClaim
                          ? 'cursor-not-allowed bg-slate-50 text-slate-400'
                          : isHighlighted
                            ? 'cursor-pointer bg-sky-50 text-slate-900'
                            : 'cursor-pointer text-slate-800 hover:bg-slate-50'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="truncate font-semibold">{u.fullName}</div>
                        <div className="truncate text-[11px] text-slate-500">{u.email}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                          {u.role}
                        </span>
                        {!u.canViewClaim && (
                          <span
                            className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800"
                            title="Adjusters without visibility to this claim cannot be mentioned or emailed"
                          >
                            No claim access
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedMentions.length > 0 ? (
              <>
                <span className="text-[11px] text-slate-500">Will notify:</span>
                {selectedMentions.map((u) => (
                  <span
                    key={u.id}
                    className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[11px] font-semibold text-sky-900"
                  >
                    @{u.fullName}
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedMentions((prev) => prev.filter((item) => item.id !== u.id))
                      }
                      className="cursor-pointer text-sky-700 hover:text-sky-950"
                      aria-label={`Remove mention ${u.fullName}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </>
            ) : (
              <span className="text-[11px] text-slate-400">
                Tip: type <code>@</code> to tag an active colleague with claim access.
              </span>
            )}
          </div>

          <button
            type="submit"
            disabled={!body.trim() || addCommentMutation.isPending}
            className="cursor-pointer rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {addCommentMutation.isPending ? 'Posting…' : 'Post Comment'}
          </button>
        </div>
      </form>
    </section>
  );
}
