import { prisma } from '../prisma';
import type { Prisma } from '@prisma/client';
import { logger } from '../logger';
import { chatJson, hasAI, aiUnavailableMessage } from './ai';
import { retrieve, buildContext, RetrievedChunk, ANTI_INJECTION_RULES } from './rag';
import { enrichResultsWithScale } from './scaleEnrich';
import { runPostExtractionValidation } from './validationRun';

// Structured field extraction, grounded in retrieved evidence. Every result
// carries its confidence, source document, page/sheet/cell pointer and an
// evidence excerpt. Confidence is a signal for reviewers — never proof of
// correctness — so results stay NEEDS_REVIEW until a human verifies them.

export type FieldSpec = { key: string; label: string; type: string; description?: string };

// First region bbox on the evidence chunk (PDF geometry) for the viewer.
const evidenceBbox = (e: RetrievedChunk | null): object | null => {
  if (!e?.regions) return null;
  for (const r of e.regions as Record<string, unknown>[]) {
    const b = r?.bbox as { x0: number; top: number; x1: number; bottom: number } | undefined;
    if (b && typeof b.x0 === 'number' && typeof b.bottom === 'number') return b;
  }
  return null;
};

export async function runExtraction(taskId: string): Promise<void> {
  const task = await prisma.extractionTask.findUnique({
    where: { id: taskId },
    include: { fields: { orderBy: { order: 'asc' } } },
  });
  if (!task || task.deletedAt) return;

  if (!hasAI()) {
    await prisma.extractionTask.update({
      where: { id: taskId },
      data: { status: 'FAILED', error: aiUnavailableMessage() },
    });
    return;
  }

  const documentIds = (task.documentIds as string[]) || [];

  // Fields are OPTIONAL. A task created with none runs auto-discovery: the
  // AI proposes fields from the documents' actual headings and table
  // structure, they are saved on the task, and extraction proceeds. A field
  // the documents don't contain still comes back as MISSING — never a
  // failure.
  if (task.fields.length === 0) {
    if (documentIds.length === 0) {
      await prisma.extractionTask.update({
        where: { id: taskId },
        data: { status: 'FAILED', error: 'No source documents selected.' },
      });
      return;
    }
    const discovered = await suggestFields(task.workspaceId, documentIds.slice(0, 3));
    if (!discovered.length) {
      await prisma.extractionTask.update({
        where: { id: taskId },
        data: { status: 'FAILED', error: 'Lumen could not detect extractable fields in these documents. Add fields manually and re-run.' },
      });
      return;
    }
    await prisma.extractionField.createMany({
      data: discovered.map((f, i) => ({
        taskId,
        key: f.key,
        label: f.label,
        type: ['text', 'number', 'currency', 'percent', 'date'].includes(f.type) ? f.type : 'text',
        description: f.description,
        order: i,
        isCustom: true,
      })),
    });
    task.fields = await prisma.extractionField.findMany({ where: { taskId }, orderBy: { order: 'asc' } });
  }

  await prisma.extractionTask.update({ where: { id: taskId }, data: { status: 'RUNNING', error: null } });

  try {
    for (const field of task.fields) {
      // Previous results for this field are replaced on re-run.
      await prisma.extractionResult.deleteMany({ where: { taskId, fieldId: field.id } });

      for (const documentId of documentIds) {
        const doc = await prisma.document.findFirst({
          where: { id: documentId, workspaceId: task.workspaceId, deletedAt: null, status: 'COMPLETED' },
          select: { id: true, name: true, tablesUnavailable: true },
        });
        if (!doc) continue;

        const retrieved = await retrieve(
          task.workspaceId,
          { documentIds: [documentId] },
          `${field.label} ${field.description ?? ''}`,
          6,
        );
        // Numeric figures live in tables: table-row chunks are preferred as
        // evidence (stable sort — original relevance order kept within groups).
        const numeric = ['number', 'currency', 'percent'].includes(field.type);
        const chunks = numeric
          ? [...retrieved].sort((a, b) => (a.kind === 'TABLE_ROW' ? 0 : 1) - (b.kind === 'TABLE_ROW' ? 0 : 1))
          : retrieved;

        let value: string | null = null;
        let unit: string | null = null;
        let confidence = 0;
        let evidence: RetrievedChunk | null = null;

        if (chunks.length > 0) {
          const res = await chatJson<{
            value: string | null;
            unit?: string | null;
            confidence?: number;
            evidence?: number[];
          }>([
            {
              role: 'system',
              content: `${ANTI_INJECTION_RULES}\n\nYou extract a single structured field from document evidence. Respond with JSON: {"value": string|null, "unit": string|null, "confidence": number 0-1, "evidence": [block numbers]}. Set value to null when the evidence does not contain the field. Confidence reflects how directly the evidence states the value — never inflate it.`,
            },
            {
              role: 'user',
              content: `Field: ${field.label}${field.description ? ` — ${field.description}` : ''}\nType: ${field.type}\n\nEvidence:\n${buildContext(chunks)}`,
            },
          ]);
          if (res) {
            value = res.value ?? null;
            unit = res.unit ?? null;
            confidence = Math.max(0, Math.min(1, Number(res.confidence ?? 0)));
            const n = Array.isArray(res.evidence) ? res.evidence[0] : undefined;
            if (typeof n === 'number' && n >= 1 && n <= chunks.length) evidence = chunks[n - 1];
          }
        }

        // A cell reference, when the evidence lives in a table row — either a
        // spreadsheet coordinate (B7) or a PDF cell ref (p3 t1 r5 c2).
        const cellMatch = evidence?.text.match(/\(([A-Z]{1,3}\d{1,5}|p\d+ t\d+ r\d+ c\d+)\)/);

        await prisma.extractionResult.create({
          data: {
            taskId,
            fieldId: field.id,
            documentId,
            value,
            unit,
            confidence,
            page: evidence?.page ?? null,
            sheet: evidence?.sheet ?? null,
            cell: cellMatch ? cellMatch[1] : null,
            bbox: (evidenceBbox(evidence) as Prisma.InputJsonValue) ?? undefined,
            excerpt: evidence ? evidence.text.slice(0, 1200) : null,
            status: value != null && evidence ? 'NEEDS_REVIEW' : 'MISSING',
            note: doc.tablesUnavailable
              ? 'Table parsing was unavailable for this document (parse service unreachable at upload time) — figures may come from prose text without table context.'
              : null,
          },
        });
      }
    }

    // Detect unit scales from document/table/page headers and annotate every
    // result with provenance + review flags before the human sees the queue.
    await enrichResultsWithScale(taskId);
    // Spec C1: post-extraction validation (component sums, balance-sheet
    // identity, unit/scale consistency, QoQ outliers) — flags land as notes
    // + flagged, so the review trust rule forces human ownership.
    await runPostExtractionValidation(task.workspaceId, taskId).catch((e) =>
      logger.warn({ err: String(e), taskId }, 'post-extraction validation skipped'),
    );

    await prisma.extractionTask.update({
      where: { id: taskId },
      data: { status: 'COMPLETED', completedAt: new Date() },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Extraction failed';
    await prisma.extractionTask.update({ where: { id: taskId }, data: { status: 'FAILED', error: message } });
    logger.error({ err, taskId }, 'extraction failed');
    throw err;
  }
}

// AI-suggested fields grounded in documents' actual headings and tables.
// Accepts one or more processed documents (up to 3 — discovery merges their
// structure and dedupes); used both by auto-discovery (0-field tasks) and
// the "Suggest fields" helper in the create modal.
export async function suggestFields(workspaceId: string, documentIds: string[]): Promise<FieldSpec[]> {
  if (!hasAI()) throw new Error(aiUnavailableMessage());

  const ids = documentIds.slice(0, 3);
  const headings = await prisma.documentSection.findMany({
    where: { documentId: { in: ids }, kind: 'HEADING' },
    orderBy: { order: 'asc' },
    take: 120,
    select: { text: true },
  });
  const tables = await prisma.documentTable.findMany({
    where: { documentId: { in: ids } },
    take: 30,
    select: { title: true, sheet: true, header: true },
  });
  const tableHint = tables
    .map((t) => `${t.title ?? ''}${t.sheet ? ` (sheet ${t.sheet})` : ''}: ${((t.header as string[]) ?? []).join(' | ')}`)
    .join('\n');

  const res = await chatJson<{ fields: FieldSpec[] }>([
    {
      role: 'system',
      content:
        'You propose structured extraction fields for business documents. Only propose fields the document structure actually supports (headings, table columns). Respond with JSON {"fields":[{"key":"snake_case","label":"…","type":"text|number|currency|percent|date","description":"…"}]}. Max 12 fields.',
    },
    {
      role: 'user',
      content: `Document headings:\n${headings.map((h) => h.text).join('\n')}\n\nTables:\n${tableHint || '(none)'}`,
    },
  ]);
  // Dedupe by key (the model can repeat itself; ExtractionField has a
  // unique (taskId, key) constraint) and cap the list.
  const seen = new Set<string>();
  const out: FieldSpec[] = [];
  for (const f of res?.fields ?? []) {
    const k = (f.key ?? '').trim().toLowerCase();
    if (!k || !f.label?.trim() || seen.has(k)) continue;
    seen.add(k);
    out.push(f);
    if (out.length >= 12) break;
  }
  return out;
}
