// Borrower (entity) company pages — one borrower end to end for quarterly
// monitoring: package status per quarter (expected vs received), documents,
// covenant standing, and the metric trend. Land here from Portfolio or the
// Data Room; never a sidebar item.

import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma';
import { ApiError, asyncH } from '../middleware/error';
import { requireAuth, requireWorkspace } from '../middleware/auth';
import { audit } from '../utils';
import { computePackage, lastNQuarters, seedPackageItems } from '../services/borrowers';
import { entityOverview } from '../services/analytics';
import { purgeOneDocument, purgeLiveDocumentChain } from '../services/maintenance';

const router = Router();

async function entityInWorkspace(entityId: string, workspaceId: string) {
  const entity = await prisma.entity.findFirst({ where: { id: entityId, workspaceId } });
  if (!entity) throw new ApiError(404, 'NOT_FOUND', 'Borrower not found.');
  return entity;
}

async function packageItemInWorkspace(itemId: string, workspaceId: string) {
  const item = await prisma.packageItem.findFirst({
    where: { id: itemId, entity: { workspaceId } },
  });
  if (!item) throw new ApiError(404, 'NOT_FOUND', 'Package item not found.');
  return item;
}

// Full company page payload.
router.get(
  '/:workspaceId/borrowers/:entityId',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const entity = await entityInWorkspace(req.params.entityId, req.ws!.id);
    await seedPackageItems(entity.id); // lazy default backfill, like inboundEmail

    const [defs, docs, overview, subsidiaries, parent] = await Promise.all([
      prisma.covenantDefinition.findMany({
        where: { entityId: entity.id, deletedAt: null },
        include: { results: { orderBy: { computedAt: 'desc' } } },
      }),
      prisma.document.findMany({
        where: { entityId: entity.id, deletedAt: null },
        orderBy: { uploadedAt: 'desc' },
        take: 25,
        select: { id: true, name: true, fileType: true, status: true, source: true, uploadedAt: true, pageCount: true },
      }),
      entityOverview(entity.id, 4),
      prisma.entity.findMany({
        where: { parentId: entity.id, workspaceId: req.ws!.id },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, _count: { select: { observations: true, covenantDefinitions: true } } },
      }),
      entity.parentId
        ? prisma.entity.findUnique({ where: { id: entity.parentId }, select: { id: true, name: true } })
        : Promise.resolve(null),
    ]);

    const latestResults = defs.map((d) => d.results[0]).filter(Boolean);
    const covenants = {
      total: defs.length,
      passes: latestResults.filter((r) => r!.status === 'PASS').length,
      fails: latestResults.filter((r) => r!.status === 'FAIL').length,
      nearBreaches: latestResults.filter((r) => {
        const nb = r!.nearBreach as { withinPct?: boolean } | null;
        return Boolean(nb?.withinPct);
      }).length,
      pendingReview: defs.filter((d) => d.status === 'AI_INFERRED').length,
      latestPeriod: latestResults[0]?.period ?? null,
    };

    res.json({
      entity: { id: entity.id, name: entity.name, createdAt: entity.createdAt },
      package: await computePackage(entity.id, lastNQuarters(4)),
      covenants,
      trend: overview, // { entity, metrics, segments, dataNotice }
      documents: docs,
      subsidiaries,
      parent,
    });
  }),
);

// Add an expected package item (what should arrive each quarter).
router.post(
  '/:workspaceId/borrowers/:entityId/package',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({
        label: z.string().trim().min(1).max(120),
        keywords: z.string().trim().min(1).max(500),
        required: z.boolean().default(true),
      })
      .parse(req.body);
    const entity = await entityInWorkspace(req.params.entityId, req.ws!.id);
    const item = await prisma.packageItem.create({
      data: { entityId: entity.id, label: body.label, keywords: body.keywords, required: body.required },
    });
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'package.item_added', targetType: 'entity', targetId: entity.id, meta: { label: body.label } });
    res.status(201).json({ item });
  }),
);

// Edit an item's label / keywords / required flag.
router.patch(
  '/:workspaceId/borrowers/package/:itemId',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({
        label: z.string().trim().min(1).max(120).optional(),
        keywords: z.string().trim().min(1).max(500).optional(),
        required: z.boolean().optional(),
      })
      .parse(req.body);
    await packageItemInWorkspace(req.params.itemId, req.ws!.id);
    const item = await prisma.packageItem.update({ where: { id: req.params.itemId }, data: body });
    res.json({ item });
  }),
);

router.delete(
  '/:workspaceId/borrowers/package/:itemId',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const item = await packageItemInWorkspace(req.params.itemId, req.ws!.id);
    await prisma.packageItem.delete({ where: { id: item.id } });
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'package.item_removed', targetType: 'entity', targetId: item.entityId, meta: { label: item.label } });
    res.json({ ok: true });
  }),
);

// Tag (or untag) a Data Room document to a borrower. Tagging also resolves
// email triage (assignmentStatus CONFIRMED); optional autoFile drops the
// document into the company's current-quarter period folder when one exists.
router.post(
  '/:workspaceId/borrowers/tag-document',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z.object({ documentId: z.string(), entityId: z.string().nullable(), autoFile: z.boolean().optional() }).parse(req.body);
    const doc = await prisma.document.findFirst({
      where: { id: body.documentId, workspaceId: req.ws!.id, deletedAt: null },
    });
    if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    if (body.entityId) await entityInWorkspace(body.entityId, req.ws!.id);

    const data: { entityId: string | null; assignmentStatus: string | null; collectionId?: string } = {
      entityId: body.entityId,
      // Tagging confirms the triage; untagging an emailed document puts it
      // back in the Unassigned inbox awaiting confirmation again.
      assignmentStatus: body.entityId ? 'CONFIRMED' : doc.source === 'EMAIL' ? 'NEEDS_CONFIRMATION' : null,
    };
    if (body.entityId && body.autoFile) {
      const quarter = lastNQuarters(1)[0];
      const folder = await prisma.collection.findFirst({
        where: { workspaceId: req.ws!.id, entityId: body.entityId, kind: 'PERIOD', periodKey: quarter, deletedAt: null },
        select: { id: true },
      });
      if (folder) data.collectionId = folder.id;
    }

    await prisma.document.update({ where: { id: doc.id }, data });
    await audit({
      workspaceId: req.ws!.id,
      actorId: req.auth!.userId,
      action: body.entityId ? 'document.tagged' : 'document.untagged',
      targetType: 'document',
      targetId: doc.id,
      meta: { entityId: body.entityId, name: doc.name, autoFiledTo: data.collectionId ?? null },
    });
    res.json({ ok: true, autoFiledTo: data.collectionId ?? null });
  }),
);

// PERMANENT delete of a borrower (?permanent=1): the company, its
// subsidiaries, their scoped folders and every document inside them (live
// with version history, and anything sitting in the Trash) are purged from
// the database AND object storage. Package items, metric observations and
// covenant definitions cascade with the entity rows; the company's reports
// are removed with it. The frontend's Cancel/Confirm dialog guards this path.
router.delete(
  '/:workspaceId/borrowers/:entityId',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const entity = await entityInWorkspace(req.params.entityId, req.ws!.id);
    if (req.query.permanent !== '1') {
      throw new ApiError(400, 'PERMANENT_REQUIRED', 'Companies are deleted permanently — call with ?permanent=1.');
    }

    // The company and every subsidiary under it (defensive against cycles).
    const ids: string[] = [];
    const stack = [entity.id];
    while (stack.length) {
      const id = stack.pop()!;
      if (ids.includes(id)) continue;
      ids.push(id);
      const kids = await prisma.entity.findMany({ where: { parentId: id }, select: { id: true } });
      for (const k of kids) stack.push(k.id);
    }

    // Purge helper for a batch of documents — live docs through their whole
    // version chain (quota released), Trash rows straight (quota already
    // released at soft delete). Failures are counted, never silent.
    let purged = 0;
    let failed = 0;
    async function purgeDocs(where: { entityId?: { in: string[] }; collectionId?: { in: string[] } }) {
      const docs = await prisma.document.findMany({ where, select: { id: true, deletedAt: true } });
      for (const d of docs) {
        try {
          if (d.deletedAt) {
            const row = await prisma.document.findUnique({ where: { id: d.id }, select: { storageKey: true } });
            if (await purgeOneDocument(d.id, row?.storageKey ?? null)) purged += 1;
            else failed += 1;
          } else {
            await purgeLiveDocumentChain(d.id); // throws when a row can't be purged
            purged += 1;
          }
        } catch {
          failed += 1;
        }
      }
    }

    // 1. Documents tagged to any of these companies.
    await purgeDocs({ entityId: { in: ids } });

    // 2. Their scoped folders — subtree collected, contents purged, folder
    //    rows deleted last (parentId is SetNull, so order doesn't matter).
    const roots = await prisma.collection.findMany({ where: { entityId: { in: ids } }, select: { id: true } });
    const folderIds: string[] = [];
    const fstack = roots.map((f) => f.id);
    while (fstack.length) {
      const id = fstack.pop()!;
      if (folderIds.includes(id)) continue;
      folderIds.push(id);
      const kids = await prisma.collection.findMany({ where: { parentId: id }, select: { id: true } });
      for (const k of kids) fstack.push(k.id);
    }
    if (folderIds.length) await purgeDocs({ collectionId: { in: folderIds } });
    await prisma.collection.deleteMany({ where: { id: { in: folderIds } } });

    // 3. Detach any survivor documents (Document→Entity is Restrict), remove
    //    the company's reports (also Restrict), then the entity rows —
    //    package items, metric observations and covenant definitions cascade.
    await prisma.document.updateMany({ where: { entityId: { in: ids } }, data: { entityId: null } });
    await prisma.report.deleteMany({ where: { entityId: { in: ids } } });
    await prisma.entity.deleteMany({ where: { id: { in: ids } } });

    await audit({
      workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'entity.purged',
      targetType: 'entity', targetId: entity.id,
      meta: { permanent: true, name: entity.name, companies: ids.length, documents: purged, failed },
      ip: req.ip,
    });
    res.json({ ok: true, permanent: true, companies: ids.length, documents: purged, failed });
  }),
);

export default router;
