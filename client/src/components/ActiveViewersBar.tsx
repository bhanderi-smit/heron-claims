import type { ClaimActiveViewerDto, UserRole } from '../types/api';

interface ActiveViewersBarProps {
  viewers: ClaimActiveViewerDto[];
  currentUserId: string | undefined;
  isConnected: boolean;
}

const ROLE_CHIP_STYLES: Record<UserRole, string> = {
  ADMIN: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  ADJUSTER: 'bg-amber-50 text-amber-800 border-amber-200',
  HANDLER: 'bg-emerald-50 text-emerald-800 border-emerald-200',
};

function getInitials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

export function ActiveViewersBar({
  viewers,
  currentUserId,
  isConnected,
}: ActiveViewersBarProps) {
  const otherViewersCount = viewers.filter((v) => v.userId !== currentUserId).length;

  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-2xs"
      aria-label="Live presence and connection status"
    >
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600">
        <span
          className={`h-2 w-2 rounded-full ${isConnected ? 'bg-emerald-500' : 'bg-amber-400'}`}
          aria-hidden="true"
        />
        {isConnected ? 'Live updates active' : 'Reconnecting…'}
      </span>

      <span className="text-slate-300">|</span>

      <span className="text-xs font-semibold text-slate-700">
        Viewing now ({viewers.length}):
      </span>

      {viewers.length === 0 ? (
        <span className="text-xs text-slate-500">Connecting presence…</span>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {viewers.map((viewer) => {
            const isSelf = viewer.userId === currentUserId;
            return (
              <span
                key={viewer.userId}
                title={`${viewer.fullName} (${viewer.role})`}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${ROLE_CHIP_STYLES[viewer.role]}`}
              >
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-white/80 text-[9px] font-bold">
                  {getInitials(viewer.fullName)}
                </span>
                <span>
                  {viewer.fullName}
                  {isSelf ? ' (you)' : ''}
                </span>
              </span>
            );
          })}
        </div>
      )}

      {otherViewersCount > 0 && (
        <span className="ml-auto rounded-md bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
          {otherViewersCount} colleague{otherViewersCount === 1 ? '' : 's'} also viewing
        </span>
      )}
    </div>
  );
}
