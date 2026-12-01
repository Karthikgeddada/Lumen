import { logger } from '../logger';
import { prisma } from '../prisma';
import { deleteObject } from './storage';

// Maintenance sweeps, run by the background worker on a slow cadence.
//
// Soft-deleted documents currently keep their file bytes and all extracted
// structure forever (the soft delete only hides the row and frees the
// workspace quota counter). On Neon's free tier (~0.5 GB) that means deleted
// files haunt the storage cap indefinitely. This sweep finishes the job:
// after PURGE_AFTER_DAYS the document is gone for good — object storage first,
// then the row, with the three non-cascading references nulled out so the
// delete cannot be blocked.

const PURGE_AFTER_DAYS = 30;
const BATCH_SIZE = 20;

// Keys that never had real bytes behind them (failed uploads, seeded demo docs).
const PLACEHOLDER_KEYS = new Set(['pending', 'demo/placeholder']);

// Purge ONE document permanently: object storage first, then the row, with
// the three non-cascading references nulled out so the delete cannot be
// blocked. Shared by the 30-day sweep and the user-facing “delete forever”
// (Trash) action. Returns false when the row is already gone or the purge
// fails — the sweep retries later; callers map false to an error.
export async function purgeOneDocument(
  documentId: string,
  knownStorageKey?: string | null,
): Promise<boolean> {
  let storageKey = knownStorageKey ?? null;
  if (knownStorageKey === undefined) {
    const row = await prisma.document.findUnique({
      where: { id: documentId },
      select: { storageKey: true },
    });
    if (!row) return false;
    storageKey = row.storageKey;
  }

  try {
    // 1. The original file bytes — never the row while the object delete
    //    is in flight, so a crash between the two leaves a doc that can be
    //    retried rather than one pointing at nothing.
    if (storageKey && !PLACEHOLDER_KEYS.has(storageKey)) {
      // A missing object must not block the purge (it may already be
      // gone — e.g. after a provider switch); deleteObject's S3 path
      // only errors on non-404s, which we swallow and log.
      await deleteObject(storageKey).catch((err) =>
        logger.warn({ err: String(err), key: storageKey }, 'purge: object delete failed — continuing'),
      );
    }

    // 2. The row. sections/tables(+rows)/chunks/summary/citations/messages cascade;
    //    ExtractionResult / AnswerEvidence / CovenantDefinition point at
    //    Document without onDelete, so their documentId is nulled first —
    //    the run history, evidence entries, and covenant definitions
    //    survive, losing only the pointer to a document the workspace
    //    already deleted.
    await prisma.$transaction([
      prisma.extractionResult.updateMany({
        where: { documentId },
        data: { documentId: null },
      }),
      prisma.answerEvidence.updateMany({
        where: { documentId },
        data: { documentId: null },
      }),
      prisma.covenantDefinition.updateMany({
        where: { documentId },
        data: { documentId: null },
      }),
      prisma.document.delete({ where: { id: documentId } }),
    ]);
    return true;
  } catch (err) {
    // The sweep must survive a stuck document; the next run retries it.
    logger.error({ err: String(err), documentId }, 'purge: document failed');
    return false;
  }
}

export async function purgeSoftDeletedDocuments(
  maxAgeDays = PURGE_AFTER_DAYS,
): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000);
  let purged = 0;

  for (;;) {
    const docs = await prisma.document.findMany({
      where: { deletedAt: { lt: cutoff } },
      select: { id: true, storageKey: true },
      take: BATCH_SIZE,
    });
    if (docs.length === 0) break;

    for (const doc of docs) {
      if (await purgeOneDocument(doc.id, doc.storageKey)) purged += 1;
    }
  }

  return purged;
}
