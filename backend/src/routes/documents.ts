import { Router } from 'express';
import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../prisma';
import { config, hasStorage } from '../config';
import { ApiError, asyncH } from '../middleware/error';
import { requireAuth, requireWorkspace, assertDocAccess } from '../middleware/auth';
import { audit, paginate, pageMeta } from '../utils';
import { assertStorageQuota, workspaceHasStorage, putObject, presignedDownloadUrl, storageKey, storageMode, dbGetObject, verifyFileToken } from '../services/storage';
import { enqueue } from '../services/queue';
import { purgeOneDocument, purgeLiveDocumentChain } from '../services/maintenance';
import { isParseable, extOf } from '../services/parsers';
import { embed, hasAI } from '../services/ai';

const router = Router({ mergeParams: true }); // inherit :workspaceId from the app.use mount — routers do not merge parent params by default

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: 20 },
});

// Upload — multipart/form-data with one or more `files`, optional `collectionId`.
// Files go straight to object storage; processing runs on the worker.
router.post(
  '/',
  requireAuth,
  requireWorkspace('EDITOR'),
  upload.array('files', 20),
  asyncH(async (req, res) => {
    if (storageMode() === 's3' && !hasStorage()) {
      throw new ApiError(503, 'STORAGE_UNCONFIGURED', 'S3 storage is selected (STORAGE_DRIVER=s3) but not configured. Set the STORAGE_* environment variables, or remove STORAGE_DRIVER to store files in the database.');
    }
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (!files.length) throw new ApiError(400, 'NO_FILES', 'No files were uploaded.');

    const collectionId = (req.body.collectionId as string | undefined) || null;
    if (collectionId) {
      const collection = await prisma.collection.findFirst({
        where: { id: collectionId, workspaceId: req.ws!.id, deletedAt: null },
      });
      if (!collection) throw new ApiError(404, 'NOT_FOUND', 'Collection not found.');
    }

    const created = [];
    const rejected: { file: string; reason: string }[] = [];
    const superseded: { file: string; replaced: string }[] = [];

    // Quota: a workspace already over its cap rejects everything up front —
    // there is literally no room. Otherwise files are admitted ONE BY ONE as
    // they fit, so an upload near the limit keeps everything that still
    // fits immediately, and only the overflow is skipped with an explicit
    // “storage is full” reason (previously one aggregate check failed the
    // whole batch). The per-file reads see the increments from earlier
    // files in this same request, so the accounting stays exact.
    const quotaMb = Math.round(config.storage.maxWorkspaceBytes / 1024 / 1024);
    if (!(await workspaceHasStorage(req.ws!.id, 0))) {
      throw new ApiError(413, 'QUOTA_EXCEEDED', `Storage is full — this workspace has reached its ${quotaMb} MB limit. Delete documents (check the Trash) or raise MAX_WORKSPACE_STORAGE_MB.`);
    }

    for (const file of files) {
      // ANY file format is accepted — the Data Room is where data is stored.
      // Formats Lumen can parse are processed as before; everything else is
      // stored as-is with status STORED (kept, downloadable, deduped).
      const ext = extOf(file.originalname) || 'bin';
      const parseable = isParseable(ext);
      if (!(await workspaceHasStorage(req.ws!.id, file.size))) {
        rejected.push({ file: file.originalname, reason: `Storage is full — the ${quotaMb} MB workspace limit would be exceeded. Delete documents (check the Trash) to free space.` });
        continue;
      }

      // Duplicate detection: identical bytes already in this workspace → skip
      // with a pointer to the existing document, never a silent second copy.
      const contentHash = createHash('sha256').update(file.buffer).digest('hex');
      const duplicate = await prisma.document.findFirst({
        where: { workspaceId: req.ws!.id, contentHash, deletedAt: null },
        select: { id: true, name: true },
      });
      if (duplicate) {
        rejected.push({ file: file.originalname, reason: `Duplicate of “${duplicate.name}” — already uploaded to this workspace.` });
        await audit({
          workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'document.duplicate_rejected',
          targetType: 'document', targetId: duplicate.id, meta: { name: file.originalname, sizeBytes: file.size },
          ip: req.ip,
        });
        continue;
      }

      const doc = await prisma.document.create({
        data: {
          workspaceId: req.ws!.id,
          collectionId,
          name: file.originalname,
          fileType: ext,
          mimeType: file.mimetype || 'application/octet-stream',
          sizeBytes: file.size,
          status: 'UPLOADING',
          storageKey: 'pending',
          ownerId: req.auth!.userId,
          contentHash,
        },
      });

      const key = storageKey(req.ws!.id, doc.id, ext);
      try {
        await putObject(key, file.buffer, file.mimetype || 'application/octet-stream');
      } catch {
        // Storage write failed: roll the row back so no zombie UPLOADING
        // document (storageKey 'pending') haunts the Data Room forever.
        await prisma.document.delete({ where: { id: doc.id } }).catch(() => {});
        rejected.push({ file: file.originalname, reason: 'Storage write failed — please try again.' });
        continue;
      }

      await prisma.$transaction([
        prisma.document.update({ where: { id: doc.id }, data: { storageKey: key, status: parseable ? 'QUEUED' : 'STORED' } }),
        prisma.workspace.update({
          where: { id: req.ws!.id },
          data: { storageUsedBytes: { increment: file.size } },
        }),
      ]);
      // Versioning: a same-named live document in the same folder is
      // superseded — the old row retires into this doc's version history
      // (folder slot freed, entityId carried over) instead of two
      // “Q3 financials.pdf” living side by side. Chain + history stay
      // reachable from the document detail page.
      const prior = await prisma.document.findFirst({
        where: {
          workspaceId: req.ws!.id,
          name: { equals: file.originalname, mode: 'insensitive' },
          collectionId,
          deletedAt: null,
          supersededById: null,
          id: { not: doc.id },
        },
        select: { id: true, entityId: true },
      });
      if (prior) {
        await prisma.$transaction([
          prisma.document.update({ where: { id: prior.id }, data: { supersededById: doc.id, collectionId: null } }),
          ...(prior.entityId ? [prisma.document.update({ where: { id: doc.id }, data: { entityId: prior.entityId } })] : []),
        ]);
        superseded.push({ file: file.originalname, replaced: prior.id });
      }
      // Only parseable formats are processed; STORED files skip the worker.
      if (parseable) await enqueue('PROCESS_DOCUMENT', { documentId: doc.id });
      await audit({
        workspaceId: req.ws!.id,
        actorId: req.auth!.userId,
        action: 'document.uploaded',
        targetType: 'document',
        targetId: doc.id,
        meta: { name: doc.name, sizeBytes: file.size, stored: !parseable || undefined },
        ip: req.ip,
      });

      created.push(await prisma.document.findUnique({ where: { id: doc.id } }));
    }

    // Even an all-rejected request answers 201 with the per-file reasons —
    // the modal shows exactly WHY each file was skipped instead of a generic
    // failure, and a partially-full upload still lands what fit.
    res.status(201).json({ documents: created, rejected, superseded });
  }),
);

// ── Folder import ──────────────────────────────────────────────────────
// A directory pick lands as an IntakeBatch: files are stored, hashed and
// deduped, but held out of the Data Room (Document.status STAGED) until a
// user reviews the tree preview and confirms where it should be filed.
// Confirm creates/attaches the folder structure and enqueues processing;
// cancel discards the batch (and its storage) cleanly.

// A node of the import preview tree — folders nested, files counted.
interface PreviewNode {
  name: string;
  path: string;
  files: { id: string; name: string; sizeBytes: number }[];
  folders: PreviewNode[];
}

const FOLDER_IMPORT_MAX_FILES = 200;
const FOLDER_IMPORT_MAX_DEPTH = 6;

const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadBytes, files: FOLDER_IMPORT_MAX_FILES },
});

// Sanitize one relative path ("Acme/2026/Q3/statements.pdf") into safe
// segments: no traversal, no hidden files, bounded depth.
function intakeSegments(path: string): string[] {
  return path.split(/[/\\]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..' && !s.startsWith('.'))
    .slice(0, FOLDER_IMPORT_MAX_DEPTH + 1);
}

// Stage a directory import: store the files, reject duplicates and junk, but
// do NOT enqueue processing — that is the whole point of the gate.
router.post(
  '/folder-import',
  requireAuth,
  requireWorkspace('EDITOR'),
  importUpload.array('files', FOLDER_IMPORT_MAX_FILES),
  asyncH(async (req, res) => {
    if (storageMode() === 's3' && !hasStorage()) {
      throw new ApiError(503, 'STORAGE_UNCONFIGURED', 'S3 storage is selected but not configured.');
    }
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    if (!files.length) throw new ApiError(400, 'NO_FILES', 'No files were uploaded.');
    let paths: unknown;
    try { paths = JSON.parse(String(req.body.paths ?? '[]')); } catch { paths = null; }
    if (!Array.isArray(paths) || paths.length !== files.length) {
      throw new ApiError(400, 'PATHS_MISMATCH', 'The folder list and files do not match. Re-select the folder and try again.');
    }

    // The picked directory's own name — every path's first segment.
    const root = intakeSegments(String((paths as string[])[0] ?? ''))[0] || 'Folder import';

    // Aggregate quota check for the whole import — BEFORE creating the batch,
    // so an over-cap workspace doesn't leave an empty orphan IntakeBatch in
    // the pending-imports resume list.
    await assertStorageQuota(req.ws!.id, files.reduce((sum, f) => sum + f.size, 0));

    const batch = await prisma.intakeBatch.create({
      data: { workspaceId: req.ws!.id, name: root, status: 'PENDING', createdById: req.auth!.userId },
    });

    const rejected: { file: string; reason: string }[] = [];
    let staged = 0;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const rel = intakeSegments(String((paths as string[])[i])).slice(1); // strip the root segment
      // Any format is accepted — stored as-is if Lumen has no parser for it.
      const ext = extOf(file.originalname) || 'bin';
      if (!rel.length) {
        rejected.push({ file: file.originalname, reason: 'Could not place this file in the folder tree.' });
        continue;
      }

      const contentHash = createHash('sha256').update(file.buffer).digest('hex');
      const duplicate = await prisma.document.findFirst({
        where: { workspaceId: req.ws!.id, contentHash, deletedAt: null },
        select: { id: true, name: true },
      });
      if (duplicate) {
        rejected.push({ file: file.originalname, reason: `Duplicate of “${duplicate.name}” — already in this workspace.` });
        continue;
      }

      const doc = await prisma.document.create({
        data: {
          workspaceId: req.ws!.id,
          name: file.originalname,
          fileType: ext,
          mimeType: file.mimetype || 'application/octet-stream',
          sizeBytes: file.size,
          status: 'STAGED', // held out of the Data Room until confirm
          storageKey: 'pending',
          ownerId: req.auth!.userId,
          contentHash,
          intakeBatchId: batch.id,
          intakePath: rel.join('/'),
        },
      });

      const key = storageKey(req.ws!.id, doc.id, ext);
      try {
        await putObject(key, file.buffer, file.mimetype || 'application/octet-stream');
      } catch {
        await prisma.document.delete({ where: { id: doc.id } }).catch(() => {});
        rejected.push({ file: file.originalname, reason: 'Storage write failed — please try again.' });
        continue;
      }
      await prisma.$transaction([
        prisma.document.update({ where: { id: doc.id }, data: { storageKey: key } }),
        prisma.workspace.update({ where: { id: req.ws!.id }, data: { storageUsedBytes: { increment: file.size } } }),
      ]);
      staged++;
    }

    await prisma.intakeBatch.update({ where: { id: batch.id }, data: { rejected } });

    if (!staged) {
      // nothing made it in — drop the empty shell, tell the user why
      await prisma.intakeBatch.update({ where: { id: batch.id }, data: { status: 'CANCELLED' } });
      throw new ApiError(400, 'ALL_REJECTED', 'None of the files could be accepted.', { rejected });
    }

    await audit({
      workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'folderimport.staged',
      targetType: 'intake_batch', targetId: batch.id,
      meta: { name: root, staged, rejected: rejected.length }, ip: req.ip,
    });
    res.status(201).json({ batchId: batch.id, name: root, staged, rejected });
  }),
);

// Pending imports (for the resume list).
router.get(
  '/folder-import',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const batches = await prisma.intakeBatch.findMany({
      where: { workspaceId: req.ws!.id, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: { _count: { select: { documents: true } } },
    });
    res.json({
      batches: batches.map((b) => ({ id: b.id, name: b.name, createdAt: b.createdAt, files: b._count.documents })),
    });
  }),
);

// Preview a staged import: the folder tree exactly as confirm will file it.
router.get(
  '/folder-import/:batchId',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const batch = await prisma.intakeBatch.findFirst({
      where: { id: req.params.batchId, workspaceId: req.ws!.id },
    });
    if (!batch) throw new ApiError(404, 'NOT_FOUND', 'Import not found.');
    const docs = await prisma.document.findMany({
      where: { intakeBatchId: batch.id, deletedAt: null },
      select: { id: true, name: true, sizeBytes: true, intakePath: true },
    });

    // Build the tree from intakePath (root segment already stripped at stage
    // time — the batch name is the root).
    const root: PreviewNode = { name: batch.name, path: '', files: [], folders: [] };
    for (const d of docs) {
      const segs = (d.intakePath ?? d.name).split('/');
      let node = root;
      for (const seg of segs.slice(0, -1)) {
        let next = node.folders.find((f) => f.name === seg);
        if (!next) {
          next = { name: seg, path: `${node.path}/${seg}`.replace(/^\//, ''), files: [], folders: [] };
          node.folders.push(next);
        }
        node = next;
      }
      node.files.push({ id: d.id, name: d.name, sizeBytes: Number(d.sizeBytes) });
    }

    res.json({
      batch: { id: batch.id, name: batch.name, createdAt: batch.createdAt, status: batch.status },
      tree: root,
      files: docs.length,
      totalBytes: docs.reduce((n, d) => n + Number(d.sizeBytes), 0),
      rejected: batch.rejected ?? [],
    });
  }),
);

// Confirm: file the staged tree into the Data Room and start processing.
router.post(
  '/folder-import/:batchId/confirm',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({ entityId: z.string().nullable().optional(), collectionId: z.string().nullable().optional() })
      .parse(req.body);

    const batch = await prisma.intakeBatch.findFirst({
      where: { id: req.params.batchId, workspaceId: req.ws!.id, status: 'PENDING' },
    });
    if (!batch) throw new ApiError(404, 'NOT_FOUND', 'Pending import not found.');

    let entityId: string | null = null;
    if (body.entityId) {
      const entity = await prisma.entity.findFirst({ where: { id: body.entityId, workspaceId: req.ws!.id } });
      if (!entity) throw new ApiError(404, 'NOT_FOUND', 'Company not found.');
      entityId = entity.id;
    }

    // Destination: an explicit folder wins; a company without a folder files
    // the import under a new folder named after the batch, scoped to it.
    let destId: string | null = null;
    if (body.collectionId) {
      const collection = await prisma.collection.findFirst({
        where: { id: body.collectionId, workspaceId: req.ws!.id, deletedAt: null },
      });
      if (!collection) throw new ApiError(404, 'NOT_FOUND', 'Folder not found.');
      destId = collection.id;
    } else if (entityId) {
      try {
        destId = (await prisma.collection.create({
          data: { workspaceId: req.ws!.id, name: batch.name, parentId: null, entityId, kind: 'CUSTOM', createdById: req.auth!.userId },
        })).id;
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          throw new ApiError(409, 'NAME_TAKEN', `A folder named “${batch.name}” already exists at the destination — pick an existing folder instead.`);
        }
        throw e;
      }
    }

    const docs = await prisma.document.findMany({
      where: { intakeBatchId: batch.id, deletedAt: null, status: 'STAGED' },
      select: { id: true, name: true, intakePath: true },
    });

    // Everything — folder chain, filing, job inserts, batch confirmation —
    // happens in ONE transaction. A failure mid-way can no longer leave a
    // half-filed batch whose re-confirm would enqueue duplicate documents;
    // the Job rows only become visible to workers when the transaction
    // commits. Folder names are unique among SIBLINGS (migration
    // 20261203_folder_uniqueness), so two companies may share "Q3 2026".
    const filed: { id: string; name: string }[] = [];
    let folderCount = 0;
    try {
      await prisma.$transaction(
        async (tx) => {
          const folderCache = new Map<string, string>(); // folder path -> collectionId
          async function ensureFolder(path: string): Promise<string> {
            const cached = folderCache.get(path);
            if (cached) return cached;
            const segs = path.split('/');
            const parentPath = segs.slice(0, -1).join('/');
            const parentId = parentPath ? await ensureFolder(parentPath) : destId;
            const name = segs[segs.length - 1];
            const existing = await tx.collection.findFirst({
              where: { name, parentId, workspaceId: req.ws!.id, deletedAt: null },
              select: { id: true },
            });
            if (existing) {
              folderCache.set(path, existing.id);
              return existing.id;
            }
            try {
              const created = await tx.collection.create({
                data: { workspaceId: req.ws!.id, name, parentId, entityId, kind: 'CUSTOM', createdById: req.auth!.userId },
              });
              folderCache.set(path, created.id);
              return created.id;
            } catch (e) {
              // Two confirms racing to create the same sibling folder: the
              // partial unique index picked a winner — share its folder.
              if ((e as { code?: string }).code === 'P2002') {
                const winner = await tx.collection.findFirst({
                  where: { name, parentId, workspaceId: req.ws!.id, deletedAt: null },
                  select: { id: true },
                });
                if (winner) {
                  folderCache.set(path, winner.id);
                  return winner.id;
                }
              }
              throw e;
            }
          }

          for (const d of docs) {
            const segs = (d.intakePath ?? d.name).split('/');
            const folderPath = segs.slice(0, -1).join('/');
            const collectionId = folderPath ? await ensureFolder(folderPath) : destId;
            // Parseable formats are queued for processing; anything else is
            // filed as-is with status STORED (kept, never parsed).
            const parseable = isParseable(extOf(d.name));
            await tx.document.update({
              where: { id: d.id },
              data: { collectionId, entityId, status: parseable ? 'QUEUED' : 'STORED' },
            });
            if (parseable) await enqueue('PROCESS_DOCUMENT', { documentId: d.id }, {}, tx);
            filed.push({ id: d.id, name: d.name });
          }

          await tx.intakeBatch.update({
            where: { id: batch.id },
            data: { status: 'CONFIRMED', confirmedAt: new Date() },
          });
          folderCount = folderCache.size;
        },
        // 200 staged files × several statements each — the default 5s
        // interactive-transaction timeout is not enough on a cold Neon pool.
        { timeout: 30_000, maxWait: 10_000 },
      );
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        throw new ApiError(409, 'NAME_TAKEN', 'A folder with this name already exists at the destination — rename it and confirm again. Nothing was filed.');
      }
      throw e;
    }

    for (const d of filed) {
      await audit({
        workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'document.uploaded',
        targetType: 'document', targetId: d.id, meta: { name: d.name, via: 'folder-import' }, ip: req.ip,
      });
    }
    await audit({
      workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'folderimport.confirmed',
      targetType: 'intake_batch', targetId: batch.id,
      meta: { name: batch.name, files: filed.length, folders: folderCount, entityId }, ip: req.ip,
    });
    res.json({ ok: true, filed: filed.length, folders: folderCount });
  }),
);

// Cancel a staged import: soft-delete its documents, release the storage.
router.delete(
  '/folder-import/:batchId',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const batch = await prisma.intakeBatch.findFirst({
      where: { id: req.params.batchId, workspaceId: req.ws!.id, status: 'PENDING' },
    });
    if (!batch) throw new ApiError(404, 'NOT_FOUND', 'Pending import not found.');
    const docs = await prisma.document.findMany({
      where: { intakeBatchId: batch.id, deletedAt: null },
      select: { sizeBytes: true },
    });
    const bytes = docs.reduce((n, d) => n + Number(d.sizeBytes), 0);
    await prisma.$transaction([
      prisma.document.updateMany({
        where: { intakeBatchId: batch.id, deletedAt: null },
        data: { deletedAt: new Date() },
      }),
      prisma.intakeBatch.update({ where: { id: batch.id }, data: { status: 'CANCELLED' } }),
      ...(bytes
        ? [prisma.workspace.update({ where: { id: req.ws!.id }, data: { storageUsedBytes: { decrement: bytes } } })]
        : []),
    ]);
    await audit({
      workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'folderimport.cancelled',
      targetType: 'intake_batch', targetId: batch.id,
      meta: { name: batch.name, files: docs.length }, ip: req.ip,
    });
    res.json({ ok: true });
  }),
);

// Library listing with search / filter / sort / pagination.
// ── Trash ─────────────────────────────────────────────────────────
// Soft-deleted documents used to vanish from the UI forever — only the
// 30-day maintenance purge ever touched them. These routes power the Trash
// view: list, restore, and delete-forever (the same purge the sweep runs).
// Declared BEFORE the '/:documentId' routes so the literal path wins.

router.get(
  '/trash',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const { skip, take, page, limit } = paginate(req.query as Record<string, unknown>);
    const q = (req.query.q as string | undefined)?.trim();
    const where = {
      workspaceId: req.ws!.id,
      deletedAt: { not: null },
      ...(q ? { name: { contains: q, mode: 'insensitive' as const } } : {}),
    };
    const [total, documents] = await Promise.all([
      prisma.document.count({ where }),
      prisma.document.findMany({
        where,
        orderBy: { deletedAt: 'desc' },
        skip,
        take,
        select: {
          id: true, name: true, fileType: true, sizeBytes: true, status: true, isDemo: true,
          source: true, uploadedAt: true, deletedAt: true,
          collection: { select: { id: true, name: true } },
          entity: { select: { id: true, name: true } },
        },
      }),
    ]);
    res.json({ documents, meta: pageMeta(total, page, limit) });
  }),
);

router.post(
  '/trash/:documentId/restore',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const doc = await prisma.document.findFirst({
      where: { id: req.params.documentId, workspaceId: req.ws!.id, deletedAt: { not: null } },
      select: { id: true, name: true, sizeBytes: true, collectionId: true },
    });
    if (!doc) throw new ApiError(404, 'NOT_FOUND', 'This document is not in the trash.');

    // Restoring re-counts the file's bytes against the quota — the soft
    // delete freed them, so a near-full workspace may legitimately refuse.
    await assertStorageQuota(req.ws!.id, Number(doc.sizeBytes));

    // The folder it lived in may itself have been soft-deleted meanwhile —
    // restore to the workspace root instead of failing the restore.
    const folderAlive = doc.collectionId
      ? await prisma.collection.findFirst({
          where: { id: doc.collectionId, workspaceId: req.ws!.id, deletedAt: null },
          select: { id: true },
        })
      : null;

    await prisma.$transaction([
      prisma.document.update({
        where: { id: doc.id },
        data: { deletedAt: null, ...(doc.collectionId && !folderAlive ? { collectionId: null } : {}) },
      }),
      prisma.workspace.update({
        where: { id: req.ws!.id },
        data: { storageUsedBytes: { increment: doc.sizeBytes } },
      }),
    ]);
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'document.restored', targetType: 'document', targetId: doc.id, ip: req.ip });
    res.json({ ok: true });
  }),
);

router.post(
  '/trash/:documentId/purge',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const doc = await prisma.document.findFirst({
      where: { id: req.params.documentId, workspaceId: req.ws!.id, deletedAt: { not: null } },
      select: { id: true, storageKey: true },
    });
    if (!doc) throw new ApiError(404, 'NOT_FOUND', 'This document is not in the trash.');
    const purged = await purgeOneDocument(doc.id, doc.storageKey);
    if (!purged) throw new ApiError(500, 'PURGE_FAILED', 'Could not delete this document permanently — try again.');
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'document.purged', targetType: 'document', targetId: doc.id, ip: req.ip });
    res.json({ ok: true });
  }),
);

// ── Bulk actions ──────────────────────────────────────────────────────
// Every Data Room action used to be per-row — re-filing 200 documents
// meant 200 clicks. These operate on a batch of ids, always re-scoped to
// the workspace, skipping demo docs and unconfirmed (STAGED) imports, and
// the delete keeps the quota math exact with one decrement for the batch.

// Supersede pre-check — the upload modal asks, before uploading, which of
// the chosen files would replace a same-named live document in the
// destination folder, so the user sees “Replaces existing” per file before
// committing instead of discovering it afterwards.
router.post(
  '/supersede-check',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({ names: z.array(z.string().trim().min(1).max(200)).min(1).max(20), collectionId: z.string().nullable() })
      .parse(req.body);
    const rows = await prisma.document.findMany({
      where: {
        workspaceId: req.ws!.id,
        name: { in: body.names, mode: 'insensitive' },
        collectionId: body.collectionId,
        deletedAt: null,
        supersededById: null,
      },
      select: { id: true, name: true, uploadedAt: true },
    });
    const supersede: Record<string, { id: string; uploadedAt: string }> = {};
    for (const r of rows) supersede[r.name.toLowerCase()] = { id: r.id, uploadedAt: r.uploadedAt.toISOString() };
    res.json({ supersede });
  }),
);

router.post(
  '/bulk-delete',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z.object({ documentIds: z.array(z.string()).min(1).max(200) }).parse(req.body);
    const docs = await prisma.document.findMany({
      where: { id: { in: body.documentIds }, workspaceId: req.ws!.id, deletedAt: null, isDemo: false, status: { not: 'STAGED' } },
      select: { id: true, sizeBytes: true },
    });
    if (!docs.length) throw new ApiError(404, 'NOT_FOUND', 'No deletable documents in this selection.');
    const totalBytes = docs.reduce((n, d) => n + Number(d.sizeBytes), 0);
    await prisma.$transaction([
      prisma.document.updateMany({
        where: { id: { in: docs.map((d) => d.id) }, workspaceId: req.ws!.id, deletedAt: null },
        data: { deletedAt: new Date() },
      }),
      prisma.workspace.update({
        where: { id: req.ws!.id },
        data: { storageUsedBytes: { decrement: totalBytes } },
      }),
    ]);
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'document.bulk_deleted', targetType: 'workspace', targetId: req.ws!.id, meta: { count: docs.length }, ip: req.ip });
    res.json({ deleted: docs.length });
  }),
);

router.post(
  '/bulk-move',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({ documentIds: z.array(z.string()).min(1).max(200), collectionId: z.string().nullable() })
      .parse(req.body);
    if (body.collectionId) {
      const col = await prisma.collection.findFirst({
        where: { id: body.collectionId, workspaceId: req.ws!.id, deletedAt: null },
      });
      if (!col) throw new ApiError(404, 'NOT_FOUND', 'Folder not found.');
    }
    const moved = await prisma.document.updateMany({
      where: { id: { in: body.documentIds }, workspaceId: req.ws!.id, deletedAt: null, isDemo: false, status: { not: 'STAGED' } },
      data: { collectionId: body.collectionId },
    });
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'document.bulk_moved', targetType: 'workspace', targetId: req.ws!.id, meta: { count: moved.count, collectionId: body.collectionId }, ip: req.ip });
    res.json({ moved: moved.count });
  }),
);

router.post(
  '/bulk-tag',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({ documentIds: z.array(z.string()).min(1).max(200), entityId: z.string().nullable() })
      .parse(req.body);
    if (body.entityId) {
      const entity = await prisma.entity.findFirst({
        where: { id: body.entityId, workspaceId: req.ws!.id },
      });
      if (!entity) throw new ApiError(404, 'NOT_FOUND', 'Company not found.');
    }
    const tagged = await prisma.document.updateMany({
      where: { id: { in: body.documentIds }, workspaceId: req.ws!.id, deletedAt: null, isDemo: false, status: { not: 'STAGED' } },
      data: { entityId: body.entityId },
    });
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'document.bulk_tagged', targetType: 'workspace', targetId: req.ws!.id, meta: { count: tagged.count, entityId: body.entityId }, ip: req.ip });
    res.json({ tagged: tagged.count });
  }),
);

router.get(
  '/',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const { skip, take, page, limit } = paginate(req.query as Record<string, unknown>);
    const q = (req.query.q as string | undefined)?.trim();
    const collectionId = req.query.collectionId as string | undefined;
    // entityId=none lists unassigned documents (the Data Room “Unassigned” inbox);
    // any other value filters to that company/subsidiary.
    const entityIdRaw = req.query.entityId as string | undefined;
    const status = req.query.status as string | undefined;
    const sort = (req.query.sort as 'name' | 'uploadedAt' | 'sizeBytes' | undefined) ?? 'uploadedAt';
    const order = (req.query.order as 'asc' | 'desc' | undefined) ?? 'desc';
    // semantic=1 turns the name-only filter into a hybrid search: name
    // matches PLUS pgvector semantic hits over document content (the same
    // HNSW cosine index RAG uses), ranked together.
    const semantic = req.query.semantic === '1' || req.query.semantic === 'true';

    const where = {
      workspaceId: req.ws!.id,
      deletedAt: null,
      // Superseded rows are retired versions — hidden from the Data Room
      // (their replacement is the visible row); they stay in history.
      supersededById: null,
      ...(q ? { name: { contains: q, mode: 'insensitive' as const } } : {}),
      ...(collectionId ? { collectionId } : {}),
      ...(entityIdRaw ? { entityId: entityIdRaw === 'none' ? null : entityIdRaw } : {}),
      // Staged files belong to an unconfirmed folder import — hidden from
      // the Data Room until the batch is confirmed or cancelled.
      ...(status ? { status: status as never } : { status: { not: 'STAGED' as const } }),
    };

    // The same filters WITHOUT the name clause — used by the semantic path
    // to fetch full rows for the merged result set (ranking, not filtering,
    // decides the order there).
    const filterWhere = {
      workspaceId: req.ws!.id,
      deletedAt: null,
      supersededById: null,
      ...(collectionId ? { collectionId } : {}),
      ...(entityIdRaw ? { entityId: entityIdRaw === 'none' ? null : entityIdRaw } : {}),
      ...(status ? { status: status as never } : { status: { not: 'STAGED' as const } }),
    };

    if (q && semantic) {
      let qEmb: number[] | null = null;
      if (hasAI()) {
        try {
          [qEmb] = await embed([q]);
        } catch {
          qEmb = null; // provider down / embeddings not configured → keyword path
        }
      }
      if (qEmb) {
        const vec = `[${qEmb.join(',')}]`;
        // Best matching chunk per document, straight from the HNSW index —
        // DISTINCT ON keeps each doc's top chunk, the outer ORDER BY ranks.
        let semRows: { did: string; snippet: string; page: number | null; score: number }[] = [];
        try {
          semRows = await prisma.$queryRaw<{ did: string; snippet: string; page: number | null; score: number }[]>(Prisma.sql`
            SELECT * FROM (
              SELECT DISTINCT ON (c."documentId")
                     c."documentId" AS did, c.text AS snippet, c.page,
                     1 - (c.emb <=> ${vec}::vector) AS score
              FROM "DocumentChunk" c
              JOIN "Document" d ON d.id = c."documentId"
              WHERE d."workspaceId" = ${req.ws!.id}
                AND d."deletedAt" IS NULL AND d."supersededById" IS NULL
                AND d.status = 'COMPLETED' AND c.emb IS NOT NULL
                ${collectionId ? Prisma.sql`AND d."collectionId" = ${collectionId}` : Prisma.empty}
                ${entityIdRaw === 'none' ? Prisma.sql`AND d."entityId" IS NULL` : entityIdRaw ? Prisma.sql`AND d."entityId" = ${entityIdRaw}` : Prisma.empty}
              ORDER BY c."documentId", c.emb <=> ${vec}::vector
            ) t ORDER BY score DESC LIMIT 100
          `);
        } catch {
          semRows = []; // pgvector unavailable in this deployment → keyword path
        }

        const nameMatches = await prisma.document.findMany({
          where: { ...filterWhere, name: { contains: q, mode: 'insensitive' as const } },
          select: { id: true },
          take: 200,
        });
        const semMap = new Map(semRows.map((r) => [r.did, r]));
        const ids = [...new Set([...nameMatches.map((d) => d.id), ...semMap.keys()])];
        if (!ids.length) {
          return res.json({ documents: [], meta: pageMeta(0, page, limit), semantic: true });
        }
        const rows = await prisma.document.findMany({
          where: { ...filterWhere, id: { in: ids } },
          select: {
            id: true, name: true, fileType: true, sizeBytes: true, pageCount: true,
            status: true, error: true, isDemo: true, uploadedAt: true, updatedAt: true, processedAt: true,
            source: true, emailFrom: true, emailSubject: true, assignmentStatus: true,
            collection: { select: { id: true, name: true } },
            entity: { select: { id: true, name: true } },
            owner: { select: { id: true, firstName: true, lastName: true } },
            _count: { select: { supersedes: true } },
          },
        });
        // Rank: name matches first (score 1), semantic hits by cosine after.
        const rank = new Map<string, number>();
        for (const d of nameMatches) rank.set(d.id, 1);
        for (const [did, r] of semMap) rank.set(did, Math.max(rank.get(did) ?? 0, Number(r.score)));
        rows.sort((a, b) => (rank.get(b.id) ?? 0) - (rank.get(a.id) ?? 0));
        const paged = rows.slice(skip, skip + take);
        return res.json({
          documents: paged.map((d) => ({
            ...d,
            semanticScore: rank.get(d.id) ?? null,
            snippet: semMap.get(d.id)?.snippet ?? null,
            snippetPage: semMap.get(d.id)?.page ?? null,
          })),
          meta: pageMeta(rows.length, page, limit),
          semantic: true,
        });
      }
    }

    const [total, documents] = await Promise.all([
      prisma.document.count({ where }),
      prisma.document.findMany({
        where,
        orderBy: { [sort]: order },
        skip,
        take,
        select: {
          id: true, name: true, fileType: true, sizeBytes: true, pageCount: true,
          status: true, error: true, isDemo: true, uploadedAt: true, updatedAt: true, processedAt: true,
          source: true, emailFrom: true, emailSubject: true, assignmentStatus: true,
          collection: { select: { id: true, name: true } },
          entity: { select: { id: true, name: true } },
          owner: { select: { id: true, firstName: true, lastName: true } },
          _count: { select: { supersedes: true } },
        },
      }),
    ]);
    res.json({ documents, meta: pageMeta(total, page, limit) });
  }),
);

// Document detail — full extracted structure for the viewer.
router.get(
  '/:documentId',
  requireAuth,
  asyncH(async (req, res) => {
    const { workspaceId } = await assertDocAccess(req, req.params.documentId);
    const doc = await prisma.document.findFirst({
      where: { id: req.params.documentId, workspaceId, deletedAt: null },
      include: {
        collection: { select: { id: true, name: true } },
        owner: { select: { id: true, firstName: true, lastName: true } },
        summary: true,
        sections: { orderBy: { order: 'asc' }, take: 4000 },
        tables: { orderBy: { order: 'asc' }, include: { rows: { orderBy: { rowIndex: 'asc' }, take: 200 } } },
        _count: { select: { chunks: true, tables: true, sections: true } },
      },
    });
    if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');

    // Version history: walk the supersede chain backwards from this doc —
    // each retired predecessor, newest first. Chains are short (usually 1–2).
    const versions: { id: string; name: string; uploadedAt: Date; sizeBytes: bigint }[] = [];
    let versionCursor = doc.supersededById;
    const seenVersions = new Set<string>([doc.id]);
    while (versionCursor) {
      if (seenVersions.has(versionCursor)) break; // belt-and-braces cycle guard
      seenVersions.add(versionCursor);
      const v = await prisma.document.findUnique({
        where: { id: versionCursor },
        select: { id: true, name: true, uploadedAt: true, sizeBytes: true, supersededById: true },
      });
      if (!v) break;
      versions.push({ id: v.id, name: v.name, uploadedAt: v.uploadedAt, sizeBytes: v.sizeBytes });
      versionCursor = v.supersededById;
    }

    res.json({ document: doc, versions });
  }),
);

// Make current — an old version returns to the top of its chain: it takes
// over the current head's folder slot, and the head retires into history.
// Intermediate chain members keep pointing up the chain, so every older
// version is still reachable from the detail page.
router.post(
  '/:documentId/make-current',
  requireAuth,
  asyncH(async (req, res) => {
    const { workspaceId } = await assertDocAccess(req, req.params.documentId, 'EDITOR');
    const start = await prisma.document.findFirst({
      where: { id: req.params.documentId, workspaceId, deletedAt: null, supersededById: { not: null } },
      select: { id: true, supersededById: true },
    });
    if (!start) throw new ApiError(400, 'ALREADY_CURRENT', 'This document is already the current version.');

    // Walk to the head of the chain (the current version).
    const seen = new Set<string>([start.id]);
    let headId = start.id;
    let headCollectionId: string | null = null;
    let cursor: string | null = start.supersededById;
    while (cursor) {
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const row = await prisma.document.findUnique({
        where: { id: cursor },
        select: { id: true, supersededById: true, collectionId: true },
      });
      if (!row) break;
      headId = row.id;
      headCollectionId = row.collectionId;
      cursor = row.supersededById;
    }
    if (headId === start.id) throw new ApiError(400, 'CHAIN_BROKEN', 'This document’s version chain is broken — contact support.');

    // Swap: `start` becomes current and takes the head's folder; the head
    // retires pointing at `start`.
    await prisma.$transaction([
      prisma.document.update({ where: { id: headId }, data: { supersededById: start.id, collectionId: null } }),
      prisma.document.update({ where: { id: start.id }, data: { supersededById: null, collectionId: headCollectionId } }),
    ]);
    await audit({ workspaceId, actorId: req.auth!.userId, action: 'document.make_current', targetType: 'document', targetId: start.id, meta: { from: headId }, ip: req.ip });
    res.json({ ok: true });
  }),
);

// Rename / move to collection.
router.patch(
  '/:documentId',
  requireAuth,
  asyncH(async (req, res) => {
    await assertDocAccess(req, req.params.documentId, 'EDITOR');
    const body = z
      .object({
        name: z.string().trim().min(1).max(200).optional(),
        collectionId: z.string().nullable().optional(),
        // Triage only supports dismissing the confirmation prompt today;
        // confirming goes through /borrowers/tag-document so package and audit
        // stay in sync.
        assignmentStatus: z.enum(['DISMISSED']).optional(),
      })
      .parse(req.body);
    if (body.collectionId) {
      // Tenancy: the target folder must belong to the document's own workspace.
      const document0 = await prisma.document.findUnique({ where: { id: req.params.documentId }, select: { workspaceId: true } });
      const collection = await prisma.collection.findFirst({
        where: { id: body.collectionId, workspaceId: document0?.workspaceId, deletedAt: null },
      });
      if (!collection) throw new ApiError(404, 'NOT_FOUND', 'Collection not found.');
    }
    const document = await prisma.document.update({ where: { id: req.params.documentId }, data: body });
    await audit({ workspaceId: document.workspaceId, actorId: req.auth!.userId, action: 'document.updated', targetType: 'document', targetId: document.id });
    res.json({ document });
  }),
);

// Soft delete (recoverable; file stays in object storage) — or, with
// ?permanent=1, an IMMEDIATE delete: the file bytes, version chain and DB
// row are gone for good, straight from the Data Room. The frontend's
// Cancel/Confirm dialog guards the permanent path.
router.delete(
  '/:documentId',
  requireAuth,
  asyncH(async (req, res) => {
    const { workspaceId } = await assertDocAccess(req, req.params.documentId, 'EDITOR');

    if (req.query.permanent === '1') {
      const doc = await prisma.document.findFirst({
        where: { id: req.params.documentId, workspaceId, deletedAt: null },
        select: { id: true, name: true },
      });
      if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
      const freed = await purgeLiveDocumentChain(doc.id);
      await audit({ workspaceId, actorId: req.auth!.userId, action: 'document.purged', targetType: 'document', targetId: doc.id, meta: { permanent: true, name: doc.name, bytesFreed: freed }, ip: req.ip });
      return res.json({ ok: true, permanent: true });
    }

    // Idempotent: only the FIRST delete decrements the quota counter. A
    // double-delete (double-click, retried request) used to subtract the
    // file's bytes twice and let the workspace drift under its real usage.
    const del = await prisma.document.updateMany({
      where: { id: req.params.documentId, workspaceId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (del.count === 1) {
      const doc = await prisma.document.findUnique({
        where: { id: req.params.documentId },
        select: { sizeBytes: true },
      });
      await prisma.workspace.update({
        where: { id: workspaceId },
        data: { storageUsedBytes: { decrement: doc!.sizeBytes } },
      });
      await audit({ workspaceId, actorId: req.auth!.userId, action: 'document.deleted', targetType: 'document', targetId: req.params.documentId });
    }
    res.json({ ok: true });
  }),
);

// Retry failed processing — and un-stick documents that have been sitting
// in PROCESSING far longer than any honest run could take (hung job, worker
// asleep on a free tier, crashed claim). Without this the only escape was
// waiting for the stale-claim requeue, which does nothing while the worker
// itself is down.
const STUCK_AFTER_MS = 15 * 60 * 1000;

router.post(
  '/:documentId/retry',
  requireAuth,
  asyncH(async (req, res) => {
    const { workspaceId } = await assertDocAccess(req, req.params.documentId, 'EDITOR');
    const doc = await prisma.document.findUnique({ where: { id: req.params.documentId } });
    if (!doc) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    if (doc.isDemo) throw new ApiError(409, 'DEMO_DOCUMENT', 'Demo documents cannot be reprocessed.');
    const stuck = doc.status === 'PROCESSING' && Date.now() - doc.updatedAt.getTime() > STUCK_AFTER_MS;
    if (doc.status !== 'FAILED' && !stuck) {
      throw new ApiError(409, 'STILL_PROCESSING', 'Processing is still in progress — retry unlocks for failed documents, or ones stuck for 15+ minutes.');
    }
    if (storageMode() === 's3' && !hasStorage()) throw new ApiError(503, 'STORAGE_UNCONFIGURED', 'S3 storage is selected but not configured. Set the STORAGE_* environment variables, or remove STORAGE_DRIVER to store files in the database.');
    await prisma.document.update({
      where: { id: req.params.documentId },
      data: { status: 'QUEUED', error: null, deletedAt: null },
    });
    await enqueue('PROCESS_DOCUMENT', { documentId: req.params.documentId });
    await audit({ workspaceId, actorId: req.auth!.userId, action: 'document.retry', targetType: 'document', targetId: req.params.documentId });
    res.json({ ok: true });
  }),
);

// Secure download — time-limited presigned URL, audit-logged.
router.get(
  '/:documentId/download',
  requireAuth,
  asyncH(async (req, res) => {
    const { workspaceId } = await assertDocAccess(req, req.params.documentId);
    const doc = await prisma.document.findUnique({ where: { id: req.params.documentId } });
    if (!doc || doc.deletedAt) throw new ApiError(404, 'NOT_FOUND', 'Document not found.');
    if (doc.isDemo || doc.storageKey === 'demo/placeholder' || doc.storageKey === 'pending') {
      throw new ApiError(404, 'NO_FILE', 'Demo documents have no original file to download.');
    }
    const url = await presignedDownloadUrl(doc.storageKey, doc.name, 300, req.query.inline === '1');
    await audit({ workspaceId, actorId: req.auth!.userId, action: 'document.download', targetType: 'document', targetId: doc.id });
    res.json({ url, expiresInSeconds: 300 });
  }),
);

// DB-storage streaming — ?t= is HMAC-signed and time-limited (same trust
// model as an S3 presigned URL; no session required).
router.get(
  '/:documentId/file',
  asyncH(async (req, res) => {
    if (!verifyFileToken(req.params.documentId, typeof req.query.t === 'string' ? req.query.t : undefined)) {
      throw new ApiError(403, 'FILE_LINK_EXPIRED', 'This download link has expired. Request a new one.');
    }
    const doc = await prisma.document.findUnique({ where: { id: req.params.documentId } });
    if (!doc || doc.deletedAt || !doc.storageKey || doc.storageKey === 'pending' || doc.storageKey === 'demo/placeholder') {
      throw new ApiError(404, 'NOT_FOUND', 'Document file not found.');
    }
    const obj = await dbGetObject(doc.storageKey);
    if (!obj) throw new ApiError(404, 'NOT_FOUND', 'Document file not found.');
    const inline = req.query.inline === '1';
    res.setHeader('Content-Type', obj.contentType);
    // inline=1 lets the browser render the file (PDF viewer, image) instead
    // of downloading it — used by the document viewer.
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${doc.name.replace(/["\\]/g, '')}"`);
    res.setHeader('Content-Length', String(obj.data.length));
    res.send(obj.data);
  }),
);

export default router;
