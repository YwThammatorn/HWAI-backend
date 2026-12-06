// Files that nothing points at any more. A file row (and its object in the bucket) lives as long as a submission attachment, an
// assignment attachment or a snapshot document refers to it; when the thing that held it is deleted (an assignment, a course, a
// student's submissions) the file is deleted with it — unless something else still holds it (a team's shared files, the same
// file attached twice). Done in the same transaction as the deletion; the objects are removed after it commits (best effort:
// files:cleanup finds any that stay).
import type { Prisma } from "../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/** The ids of the files held by the attachments and snapshots of every assignment matching `where` (and of their submissions). */
export async function filesHeldByAssignments(tx: Tx, where: Prisma.AssignmentWhereInput): Promise<string[]> {
  const [own, handedIn, documents] = await Promise.all([
    tx.assignmentAttachment.findMany({ where: { fileId: { not: null }, assignment: where }, select: { fileId: true } }),
    tx.submissionAttachment.findMany({ where: { fileId: { not: null }, submission: { assignment: where } }, select: { fileId: true } }),
    tx.submissionSnapshot.findMany({ where: { submission: { assignment: where } }, select: { documentFileId: true } }),
  ]);
  return [...new Set([...own.map((r) => r.fileId), ...handedIn.map((r) => r.fileId), ...documents.map((r) => r.documentFileId)].flatMap((id) => (id ? [id] : [])))];
}

/** Deletes the rows of those of `ids` that nothing points at now; returns the storage keys of their objects. */
export async function deleteUnreferencedFiles(tx: Tx, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const gone = await tx.storedFile.findMany({
    where: { id: { in: ids }, submissionAttachments: { none: {} }, assignmentAttachments: { none: {} }, snapshotDocuments: { none: {} } },
    select: { id: true, storageKey: true },
  });
  await tx.storedFile.deleteMany({ where: { id: { in: gone.map((f) => f.id) } } });
  return gone.map((f) => f.storageKey);
}
