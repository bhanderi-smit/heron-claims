import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import { formatFileSize } from '../lib/claims';
import type { ClaimSummaryDto } from '../types/api';

const MAX_SIZE_BYTES = 10 * 1024 * 1024;

export function ClaimUploadModal({
  onClose,
  onUploaded,
}: {
  onClose: () => void;
  onUploaded: (claim: ClaimSummaryDto) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const mutation = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append('file', file, file.name);
      return apiFetch<{ claim: ClaimSummaryDto }>('/api/v1/claims', {
        method: 'POST',
        body: formData,
      });
    },
    onSuccess: (res) => {
      onUploaded(res.claim);
    },
    onError: (err) => {
      setClientError(err instanceof ApiError ? err.message : 'Failed to upload claim PDF.');
    },
  });

  const handleSelectFile = (file: File | null) => {
    setClientError(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (file.size === 0) {
      setClientError('The selected file is empty.');
      setSelectedFile(null);
      return;
    }
    if (file.size > MAX_SIZE_BYTES) {
      setClientError('File exceeds the 10 MB maximum upload limit.');
      setSelectedFile(null);
      return;
    }
    if (file.type && file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setClientError('Only PDF (.pdf) documents are supported.');
      setSelectedFile(null);
      return;
    }
    setSelectedFile(file);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div
        className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl"
        role="dialog"
        aria-label="Upload Claim PDF"
      >
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Upload Claim PDF</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Upload a claim notification PDF (up to 10 MB). Fields will be extracted automatically in the background.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={mutation.isPending}
            className="cursor-pointer rounded-md px-2 py-1 text-sm text-slate-500 hover:bg-slate-100 disabled:opacity-50"
          >
            Close
          </button>
        </div>

        {clientError && (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {clientError}
          </div>
        )}

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            const dropped = e.dataTransfer.files?.[0] ?? null;
            handleSelectFile(dropped);
          }}
          className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed p-8 text-center transition ${
            isDragging
              ? 'border-slate-900 bg-slate-100'
              : 'border-slate-300 bg-slate-50/70 hover:border-slate-400'
          }`}
        >
          <input
            ref={inputRef}
            id="claim-pdf-file-input"
            type="file"
            accept="application/pdf,.pdf"
            className="sr-only"
            onChange={(e) => handleSelectFile(e.target.files?.[0] ?? null)}
          />
          <p className="text-sm font-medium text-slate-800">
            {selectedFile ? selectedFile.name : 'Drag and drop a claim PDF here'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {selectedFile
              ? `${formatFileSize(selectedFile.size)} • Ready to upload`
              : 'PDF documents only, maximum 10 MB'}
          </p>
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            disabled={mutation.isPending}
            className="mt-4 cursor-pointer rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
          >
            {selectedFile ? 'Choose a different PDF' : 'Browse PDF File'}
          </button>
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={mutation.isPending}
            className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!selectedFile || mutation.isPending}
            onClick={() => {
              if (selectedFile) {
                setClientError(null);
                mutation.mutate(selectedFile);
              }
            }}
            className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {mutation.isPending ? 'Uploading…' : 'Upload & Extract'}
          </button>
        </div>
      </div>
    </div>
  );
}
