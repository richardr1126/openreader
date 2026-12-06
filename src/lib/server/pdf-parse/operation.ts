import { getComputeWorkerClient } from '@/lib/server/compute-worker/client';
import { documentKey } from '@/lib/server/documents/blobstore';
import type {
  PdfLayoutResolution,
  PdfLayoutResult,
  ComputeOperation,
} from '@/lib/server/compute-worker/protocol';

function currentPdfOperationInput(documentId: string, namespace: string | null, forceToken?: string): {
  documentId: string;
  namespace: string | null;
  documentObjectKey: string;
  replaceToken?: string;
} {
  return {
    documentId,
    namespace,
    documentObjectKey: documentKey(documentId, namespace),
    ...(forceToken ? { replaceToken: forceToken } : {}),
  };
}

export async function resolveCurrentPdfParse(input: {
  documentId: string;
  namespace: string | null;
}): Promise<PdfLayoutResolution> {
  return getComputeWorkerClient().resolvePdfLayout(currentPdfOperationInput(
    input.documentId,
    input.namespace,
  ));
}

export async function createOrReuseCurrentPdfParseOperation(input: {
  documentId: string;
  namespace: string | null;
  forceToken?: string;
}): Promise<ComputeOperation<PdfLayoutResult>> {
  return getComputeWorkerClient().createPdfLayoutOperation(currentPdfOperationInput(
    input.documentId,
    input.namespace,
    input.forceToken,
  ));
}
