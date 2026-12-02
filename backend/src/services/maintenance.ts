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

// Purge a LIVE document permanently — the Data Room's immediate “delete for
// good” action (distinct from the Trash purge, which handles already
// soft-deleted rows). The document's whole version chain goes with it:
// predecessors keep deletedAt null (their bytes still count against the
// quota) and their supersededBy FK is SetNull, so deleting only the head
// would detach them mid-chain and resurrect them as live, unassigned
// documents. Predecessors are purged FIRST — if any of them fails, the
// head is left untouched and the caller surfaces the error.
// Returns the total quota bytes freed; throws when any row cannot be
// purged (nothing is half-deleted: the head only goes once its history
// is gone).
export async function purgeLiveDocumentChain(documentId: string): Promise<number> {
  const head = await prisma.document.findUnique({
    where: { id: documentId },
    select: { id: true, workspaceId: true, storageKey: true, sizeBytes: true, deletedAt: true, supersededById: true },
  });
  if (!head || head.deletedAt) return 0;

  // Collect the version history (predecessors) before touching anything.
  const chain: { id: string; storageKey: string; sizeBytes: bigint }[] = [];
  const seen = new Set<string>([head.id]);
  let cursor = head.supersededById;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const v = await prisma.document.findUnique({
      where: { id: cursor },
      select: { id: true, storageKey: true, sizeBytes: true, deletedAt: true, supersededById: true },
    });
    if (!v) break;
    if (!v.deletedAt) chain.push({ id: v.id, storageKey: v.storageKey, sizeBytes: v.sizeBytes });
    cursor = v.supersededById;
  }

  const rows = [
    ...chain.reverse(), // oldest first
    { id: head.id, storageKey: head.storageKey, sizeBytes: head.sizeBytes },
  ];
  let freed = 0;
  for (const row of rows) {
    const ok = await purgeOneDocument(row.id, row.storageKey);
    if (!ok) throw new Error(`purge failed for document ${row.id}`);
    freed += Number(row.sizeBytes);
  }
  if (freed > 0) {
    await prisma.workspace.update({
      where: { id: head.workspaceId },
      data: { storageUsedBytes: { decrement: BigInt(freed) } },
    });
  }
  return freed;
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
