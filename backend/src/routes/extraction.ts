import { Router } from 'express';
import { Prisma } from '@prisma/client';
import * as XLSX from 'xlsx';
import { z } from 'zod';
import { prisma } from '../prisma';
import { ApiError, asyncH } from '../middleware/error';
import { requireAuth, requireWorkspace } from '../middleware/auth';
import { audit } from '../utils';
import { enqueue, enqueueOnce } from '../services/queue';
import { runExtraction, suggestFields } from '../services/extract';
import { ingestForTask } from '../services/analytics';
import { applyScaleResolution, scaleFlags, scaleUnresolved } from '../services/trust';

const router = Router();

// ── Validation rules (spec C1) — per-workspace config ────────────────
// Component sums, balance-sheet identities and QoQ outliers, with per-rule
// tolerances. Stored as WorkspaceSetting "validation.rules"; the extraction
// runner reads it after scale enrichment and flags any figure that fails.
const validationConfigSchema = z.object({
  componentSums: z.array(z.object({
    label: z.string().trim().max(80).optional(),
    total: z.string().trim().min(1).max(60),
    components: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
    tolerancePct: z.number().min(0).max(50).optional(),
  })).max(20).optional(),
  balanceSheets: z.array(z.object({
    assets: z.string().trim().min(1).max(60),
    liabilities: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
    equity: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
    tolerancePct: z.number().min(0).max(50).optional(),
  })).max(10).optional(),
  qoqOutlierPct: z.number().min(1).max(1000).nullable().optional(),
});

router.get(
  '/workspaces/:workspaceId/validation',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const setting = await prisma.workspaceSetting.findUnique({
      where: { workspaceId_key: { workspaceId: req.ws!.id, key: 'validation.rules' } },
    });
    res.json({ rules: setting?.value ?? {} });
  }),
);

router.put(
  '/workspaces/:workspaceId/validation',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const rules = validationConfigSchema.parse(req.body ?? {});
    await prisma.workspaceSetting.upsert({
      where: { workspaceId_key: { workspaceId: req.ws!.id, key: 'validation.rules' } },
      create: { workspaceId: req.ws!.id, key: 'validation.rules', value: rules },
      update: { value: rules },
    });
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'validation.rules.updated', targetType: 'workspace', targetId: req.ws!.id });
    res.json({ rules });
  }),
);

// Templates (built-in + workspace custom)
router.get(
  '/workspaces/:workspaceId/extractions/templates',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const templates = await prisma.extractionTemplate.findMany({
      where: { OR: [{ workspaceId: null }, { workspaceId: req.ws!.id }] },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ templates });
  }),
);

router.post(
  '/workspaces/:workspaceId/extractions/templates',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        description: z.string().trim().max(300).optional(),
        fields: z.array(z.object({
          key: z.string().trim().min(1).max(60),
          label: z.string().trim().min(1).max(120),
          type: z.enum(['text', 'number', 'currency', 'percent', 'date']).default('text'),
          description: z.string().trim().max(300).optional(),
        })).min(1).max(40),
      })
      .parse(req.body);
    const template = await prisma.extractionTemplate.create({
      data: { workspaceId: req.ws!.id, name: body.name, description: body.description, fields: body.fields },
    });
    res.status(201).json({ template });
  }),
);

// AI-suggested fields from a processed document's real structure — used by
// the "Suggest fields" helper in the create modal (before a task exists).
router.post(
  '/workspaces/:workspaceId/extractions/suggest-fields',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const { documentId } = z.object({ documentId: z.string() }).parse(req.body);
    const doc = await prisma.document.findFirst({
      where: { id: documentId, workspaceId: req.ws!.id, deletedAt: null, status: 'COMPLETED' },
      select: { id: true },
    });
    if (!doc) throw new ApiError(400, 'NO_DOCUMENT', 'Pick a processed document to suggest fields from.');
    const fields = await suggestFields(req.ws!.id, [documentId]);
    res.json({ fields });
  }),
);

// Task list
router.get(
  '/workspaces/:workspaceId/extractions',
  requireAuth,
  requireWorkspace('VIEWER'),
  asyncH(async (req, res) => {
    const tasks = await prisma.extractionTask.findMany({
      where: { workspaceId: req.ws!.id, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true, name: true, status: true, error: true, createdAt: true, completedAt: true, firstRunAt: true,
        documentIds: true,
        _count: { select: { fields: true, results: { where: { status: 'NEEDS_REVIEW' } } } },
      },
    });
    res.json({ tasks });
  }),
);

// Create task + fields. Fields are OPTIONAL (auto-discovery runs when none
// are given). Source documents are the only requirement. The run itself is
// NOT enqueued here — it starts the first time the task is opened (see
// POST /extraction-tasks/:taskId/start). Documents still in STORED state
// (uploads are never auto-processed) are accepted: their processing is
// enqueued here so they are ready by the time the user opens the task.
router.post(
  '/workspaces/:workspaceId/extractions',
  requireAuth,
  requireWorkspace('EDITOR'),
  asyncH(async (req, res) => {
    const body = z
      .object({
        name: z.string().trim().min(1).max(120),
        templateId: z.string().optional().nullable(),
        documentIds: z.array(z.string()).min(1).max(20),
        fields: z.array(z.object({
          key: z.string().trim().min(1).max(60),
          label: z.string().trim().min(1).max(120),
          type: z.enum(['text', 'number', 'currency', 'percent', 'date']).default('text'),
          description: z.string().trim().max(300).optional(),
          isCustom: z.boolean().optional().default(false),
        })).max(40).default([]),
      })
      .parse(req.body);

    // Blank field rows are dropped, not rejected — the form allows empty
    // placeholders while typing.
    const fields = body.fields.filter((f) => f.label.trim().length > 0);

    const docs = await prisma.document.findMany({
      where: { id: { in: body.documentIds }, workspaceId: req.ws!.id, deletedAt: null, status: { in: ['COMPLETED', 'STORED'] } },
      select: { id: true, status: true },
    });
    if (!docs.length) throw new ApiError(400, 'NO_DOCUMENTS', 'Select at least one document (processed, or stored and ready to process).');
    const storedIds = docs.filter((d) => d.status === 'STORED').map((d) => d.id);

    const task = await prisma.extractionTask.create({
      data: {
        workspaceId: req.ws!.id,
        name: body.name,
        templateId: body.templateId ?? null,
        documentIds: docs.map((d) => d.id),
        createdById: req.auth!.userId,
        fields: {
          create: fields.map((f, i) => ({
            key: f.key, label: f.label, type: f.type, description: f.description, order: i, isCustom: f.isCustom ?? false,
          })),
        },
      },
      include: { fields: true },
    });

    // First-open run model: creating a task does NOT start the extraction.
    // The run fires the first time the task is opened (the detail view calls
    // POST /start), and only the explicit Re-extract action runs it again
    // after that. Stored documents are still processed here — choosing one
    // in an extraction IS the user asking for it to be processed.
    for (const id of storedIds) await enqueue('PROCESS_DOCUMENT', { documentId: id });
    await audit({ workspaceId: req.ws!.id, actorId: req.auth!.userId, action: 'extraction.run', targetType: 'extraction_task', targetId: task.id, meta: { name: task.name, autoProcess: storedIds.length || undefined } });
    res.status(201).json({ task, processingFirst: storedIds.length });
  }),
);

// Task detail with fields + results (evidence included for the review panel)
router.get(
  '/extraction-tasks/:taskId',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({
      where: { id: req.params.taskId, deletedAt: null },
      include: {
        fields: { orderBy: { order: 'asc' } },
        results: {
          include: {
            field: { select: { key: true, label: true, type: true } },
            document: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    // Workspace isolation: caller must be a member of the owning workspace.
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
    });
    if (!membership) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    res.json({ task });
  }),
);

router.patch(
  '/extraction-tasks/:taskId',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({ where: { id: req.params.taskId, deletedAt: null } });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
    const body = z.object({ name: z.string().trim().min(1).max(120) }).parse(req.body);
    const updated = await prisma.extractionTask.update({ where: { id: task.id }, data: { name: body.name } });
    res.json({ task: updated });
  }),
);

router.delete(
  '/extraction-tasks/:taskId',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({ where: { id: req.params.taskId, deletedAt: null } });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
    await prisma.extractionTask.update({ where: { id: task.id }, data: { deletedAt: new Date() } });
    res.json({ ok: true });
  }),
);

// Re-extract (explicit re-run — replaces previous results). The ONLY way a
// task that has already run executes again; first open uses /start instead.
router.post(
  '/extraction-tasks/:taskId/rerun',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({ where: { id: req.params.taskId, deletedAt: null } });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
    await prisma.extractionTask.update({ where: { id: task.id }, data: { status: 'PENDING', error: null } });
    await enqueue('RUN_EXTRACTION', { taskId: task.id });
    res.json({ ok: true });
  }),
);

// Start a task's FIRST run. Called by the detail view the first time a
// never-run task is opened. Idempotent by design: a task that has already run
// (or is running) is a no-op — only the explicit Re-extract action re-runs it.
router.post(
  '/extraction-tasks/:taskId/start',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({ where: { id: req.params.taskId, deletedAt: null } });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
    // Already started (or settled): nothing to do — the stored run info shows.
    if (task.firstRunAt || task.status !== 'PENDING') return res.json({ ok: true, started: false });
    // Source documents must be ready; a Stored document still processing
    // would make the run come back empty. Stamp the intent so the gate in
    // processing.ts fires the run the moment every document completes —
    // one open is enough, the user never has to reopen the task.
    const ids = (task.documentIds as string[]) || [];
    const unready = await prisma.document.count({
      where: { id: { in: ids }, deletedAt: null, status: { not: 'COMPLETED' } },
    });
    if (unready > 0) {
      await prisma.extractionTask.update({
        where: { id: task.id },
        data: { startRequestedAt: task.startRequestedAt ?? new Date() },
      });
      return res.json({ ok: true, started: false, reason: 'documents-processing' });
    }
    await enqueueOnce('RUN_EXTRACTION', { taskId: task.id });
    await audit({ workspaceId: task.workspaceId, actorId: req.auth!.userId, action: 'extraction.start', targetType: 'extraction_task', targetId: task.id, meta: { name: task.name } });
    res.json({ ok: true, started: true });
  }),
);

// AI-suggested fields from a document's real structure.
router.post(
  '/extraction-tasks/:taskId/suggest-fields',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({ where: { id: req.params.taskId, deletedAt: null } });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
    const { documentId } = z.object({ documentId: z.string() }).parse(req.body);
    const fields = await suggestFields(task.workspaceId, [documentId]);
    res.json({ fields });
  }),
);

// Add a custom field to a task.
router.post(
  '/extraction-tasks/:taskId/fields',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({ where: { id: req.params.taskId, deletedAt: null } });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
    const body = z.object({
      key: z.string().trim().min(1).max(60),
      label: z.string().trim().min(1).max(120),
      type: z.enum(['text', 'number', 'currency', 'percent', 'date']).default('text'),
      description: z.string().trim().max(300).optional(),
    }).parse(req.body);
    const order = await prisma.extractionField.count({ where: { taskId: task.id } });
    const field = await prisma.extractionField.create({
      data: { taskId: task.id, key: body.key, label: body.label, type: body.type, description: body.description, order, isCustom: true },
    });
    res.status(201).json({ field });
  }),
);

// Review an extraction result: verify / edit / reject / flag.
router.patch(
  '/extraction-results/:resultId',
  requireAuth,
  asyncH(async (req, res) => {
    const result = await prisma.extractionResult.findUnique({
      where: { id: req.params.resultId },
      include: { task: { select: { id: true, workspaceId: true } } },
    });
    if (!result) throw new ApiError(404, 'NOT_FOUND', 'Result not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: result.task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'REVIEWER', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'Reviewing requires the Reviewer role or higher.');
    }

    const body = z
      .object({
        value: z.string().max(500).nullable().optional(),
        status: z.enum(['VERIFIED', 'NEEDS_REVIEW', 'REJECTED', 'MISSING']).optional(),
        flagged: z.boolean().optional(),
        note: z.string().trim().max(500).optional(),
        // TRUST RULE: verifying a figure with unresolved scale flags requires
        // an explicit resolution — confirm as shown, or supply the correct scale.
        scaleResolution: z
          .union([
            z.object({ confirm: z.literal(true), note: z.string().trim().max(500).optional() }),
            z.object({ multiplier: z.number().finite(), label: z.string().trim().max(40).optional(), note: z.string().trim().max(500).optional() }),
          ])
          .optional(),
      })
      .parse(req.body);

    // TRUST RULE: a flagged figure can never be verified silently — the
    // analyst must explicitly confirm it or supply the correct scale.
    if (body.status === 'VERIFIED' && scaleUnresolved(result.scale) && !body.scaleResolution) {
      throw new ApiError(
        422,
        'UNRESOLVED_SCALE',
        'This figure has unresolved scale flags. Confirm it as shown or supply the correct scale before verifying.',
        { flags: scaleFlags(result.scale) },
      );
    }
    const scale = body.scaleResolution
      ? (applyScaleResolution(result.scale, body.scaleResolution, req.auth!.userId) as unknown as Prisma.InputJsonValue)
      : undefined;

    const updated = await prisma.extractionResult.update({
      where: { id: result.id },
      data: {
        ...(body.value !== undefined ? { value: body.value } : {}),
        ...(body.status ? { status: body.status } : {}),
        ...(body.flagged !== undefined ? { flagged: body.flagged } : {}),
        ...(body.note !== undefined ? { note: body.note } : {}),
        ...(scale !== undefined ? { scale } : {}),
        reviewedById: req.auth!.userId,
        reviewedAt: new Date(),
      },
    });
    if (body.status === 'VERIFIED') {
      await audit({ workspaceId: result.task.workspaceId, actorId: req.auth!.userId, action: 'extraction.verified', targetType: 'extraction_result', targetId: result.id });
      // AUTO-SYNC SPINE: a verified result automatically feeds analytics —
      // and covenant tests, reports and charts read from those observations.
      // Fire-and-forget through the queue (deduped, idempotent): the review
      // response must never fail or wait because of the sync, and the
      // ingest's own trust rules (scale resolution, overwrite guard) apply
      // exactly as they do on the manual route.
      void enqueueOnce('INGEST_ANALYTICS', {
        workspaceId: result.task.workspaceId,
        taskId: result.task.id,
      }).catch(() => {});
    }
    if (body.scaleResolution) {
      await audit({ workspaceId: result.task.workspaceId, actorId: req.auth!.userId, action: 'extraction.scale_resolved', targetType: 'extraction_result', targetId: result.id, meta: { resolution: body.scaleResolution } });
    }
    res.json({ result: updated });
  }),
);

// Feed verified results into analytics (as AI-inferred observations).
router.post(
  '/extraction-tasks/:taskId/ingest-analytics',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({ where: { id: req.params.taskId, deletedAt: null } });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
      select: { role: true },
    });
    if (!membership || !['OWNER', 'ADMIN', 'EDITOR'].includes(membership.role)) {
      throw new ApiError(403, 'FORBIDDEN', 'You do not have permission to perform this action.');
    }
    // Manual re-sync: verified results feed analytics as AI-inferred
    // observations. Runs the same ingestForTask the worker runs on every
    // verify — idempotent, so this button is a safe re-sync (e.g. after
    // resolving a conflict or restoring an entity).
    const { created, refused, conflicts } = await ingestForTask(task.workspaceId, task.id);
    const entity = await prisma.entity.findFirst({
      where: { workspaceId: task.workspaceId, name: task.name },
      select: { id: true },
    });
    res.json({ ok: true, entityId: entity?.id ?? null, created, refused, conflicts });
  }),
);

// Export: CSV or Excel, one row per field × document.
router.get(
  '/extraction-tasks/:taskId/export',
  requireAuth,
  asyncH(async (req, res) => {
    const task = await prisma.extractionTask.findFirst({
      where: { id: req.params.taskId, deletedAt: null },
      include: {
        fields: { orderBy: { order: 'asc' } },
        results: { include: { document: { select: { name: true } } } },
      },
    });
    if (!task) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');
    const membership = await prisma.membership.findFirst({
      where: { workspaceId: task.workspaceId, userId: req.auth!.userId, deletedAt: null },
    });
    if (!membership) throw new ApiError(404, 'NOT_FOUND', 'Extraction task not found.');

    const format = (req.query.format as string) === 'csv' ? 'csv' : 'xlsx';
    const rows: (string | number)[][] = [
      ['Field', 'Document', 'Value', 'Unit', 'Confidence', 'Status', 'Page', 'Sheet', 'Cell', 'Evidence'],
    ];
    for (const r of task.results) {
      rows.push([
        r.fieldId ? task.fields.find((f) => f.id === r.fieldId)?.label ?? r.fieldId : '',
        r.document?.name ?? '',
        r.value ?? '',
        r.unit ?? '',
        Math.round(r.confidence * 100),
        r.status,
        r.page ?? '',
        r.sheet ?? '',
        r.cell ?? '',
        r.excerpt ?? '',
      ]);
    }

    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!cols'] = [{ wch: 32 }, { wch: 40 }, { wch: 22 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 8 }, { wch: 12 }, { wch: 8 }, { wch: 60 }];

    if (format === 'csv') {
      const csv = XLSX.utils.sheet_to_csv(ws);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${task.name.replace(/["\\]/g, '')}.csv"`);
      res.send(csv);
    } else {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Extraction');
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${task.name.replace(/["\\]/g, '')}.xlsx"`);
      res.send(buf);
    }
  }),
);

export default router;
