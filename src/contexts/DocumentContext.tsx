'use client';

import toast from 'react-hot-toast';
import { createContext, useCallback, useContext, useEffect, useMemo, ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BaseDocument } from '@/types/documents';
import {
  deleteDocuments as deleteServerDocuments,
} from '@/lib/client/api/documents';
import { evictCachedDocument } from '@/lib/client/cache/documents';
import { useAuthSession } from '@/hooks/useAuthSession';
import { useDocumentUploads } from '@/hooks/useDocumentUploads';
import { queryKeys } from '@/lib/client/query-keys';
import type { DocumentUploadSummary } from '@/lib/client/uploads/state';

interface DocumentContextType {
  uploadDocuments: (
    files: File[],
    options?: { folderId?: string; signal?: AbortSignal },
  ) => Promise<BaseDocument[]>;
  uploadSummary: DocumentUploadSummary | null;
  cancelUploads: () => void;
  retryFailedUploads: () => void;
  dismissUploadStatus: () => void;
  deleteDocuments: (ids: string[]) => Promise<void>;
  refreshDocuments: () => Promise<void>;
}

const DocumentContext = createContext<DocumentContextType | undefined>(undefined);

export function DocumentProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { data: sessionData, isPending: isSessionPending } = useAuthSession();
  const sessionKey = sessionData?.user?.id ?? 'no-session';
  const documentsQueryKey = useMemo(() => queryKeys.documents(sessionKey), [sessionKey]);

  const uploads = useDocumentUploads(documentsQueryKey);

  const refreshDocuments = useCallback(async () => {
    if (isSessionPending) return;
    await queryClient.invalidateQueries({ queryKey: documentsQueryKey });
  }, [isSessionPending, queryClient, documentsQueryKey]);

  useEffect(() => {
    const handler = () => {
      refreshDocuments().catch((err) => {
        console.error('Failed to refresh documents after change event:', err);
      });
    };

    window.addEventListener('openreader:documentsChanged', handler as EventListener);
    return () => {
      window.removeEventListener('openreader:documentsChanged', handler as EventListener);
    };
  }, [refreshDocuments]);

  const deleteMutation = useMutation({
    mutationFn: (ids: string[]) => deleteServerDocuments({ ids }),
    onError: (_error, ids) => { toast.error(ids.length === 1 ? 'Could not delete the document' : 'Could not delete the documents'); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: documentsQueryKey }),
  });

  const deleteDocuments = useCallback(async (ids: string[]) => {
    await deleteMutation.mutateAsync(ids);
    await Promise.all(ids.map((id) => evictCachedDocument(id)));
  }, [deleteMutation]);

  return (
    <DocumentContext.Provider value={{
      uploadDocuments: uploads.uploadDocuments,
      uploadSummary: uploads.uploadSummary,
      cancelUploads: uploads.cancelUploads,
      retryFailedUploads: uploads.retryFailedUploads,
      dismissUploadStatus: uploads.dismissUploadStatus,
      deleteDocuments,
      refreshDocuments,

    }}>
      {children}
    </DocumentContext.Provider>
  );
}

export function useDocuments() {
  const context = useContext(DocumentContext);
  if (context === undefined) {
    throw new Error('useDocuments must be used within a DocumentProvider');
  }
  return context;
}
