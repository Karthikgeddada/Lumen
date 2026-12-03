import { prisma } from '../prisma';
import { Prisma } from '@prisma/client';
import { logger } from '../logger';
import { chatJson, hasAI, aiUnavailableMessage } from './ai';
import { config } from '../config';
import { verifyQuote } from './quotes';
import { retrieve, buildContext, RetrievedChunk, ANTI_INJECTION_RULES } from './rag';
import { enrichResultsWithScale } from './scaleEnrich';
import { runPostExtractionValidation } from './validationRun';

// Structured field extraction, grounded in retrieved evidence. Every result
// carries its confidence, source document, page/sheet/cell pointer and an
// evidence excerpt. Confidence is a signal for reviewers — never proof of
// correctness — so results stay NEEDS_REVIEW until a human verifies them.

export type FieldSpec = { key: string; label: string; type: string; description?: string };

// Shape of the extraction model's answer (chatJson parses into this).
type ExtractionResponse = {
  value: string | null;
  unit?: string | null;
  confidence?: number;
  evidence?: number[];
  quote?: string | null;
};

// JSON-schema-constrained output for the extraction call (see chatJson): the
// provider enforces the declared shape, so an unparseable response becomes
// the rare fallback case instead of a silently lost value.
const EXTRACTION_SCHEMA = {
  type: 'object',
  properties: {
    value: { type: ['string', 'null'], description: 'The extracted value exactly as the document states it, or null when the evidence does not contain the field.' },
    unit: { type: ['string', 'null'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    evidence: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 3 },
    quote: { type: ['string', 'null'], description: 'Verbatim span (max 300 chars) copied character-for-character from the cited evidence block; null when value is null.' },
  },
  required: ['value', 'unit', 'confidence', 'evidence', 'quote'],
  additionalProperties: false,
};

// ── Progress pipeline (detail view's live status) ──────────────────
// Stages the user sees: Parsing → Extracting → Evaluating → Almost ready →
// Done. Written straight to the task row; the modal polls it every few
// seconds while the run is live. A failed write must never fail the run.
export type ExtractStage = 'QUEUED' | 'PARSING' | 'EXTRACTING' | 'EVALUATING' | 'FINISHING' | 'DONE';

async function setProgress(taskId: string, stage: ExtractStage, pct: number, detail?: string): Promise<void> {
  try {
    await prisma.extractionTask.update({
      where: { id: taskId },
      data: { progress: { stage, pct: Math.max(0, Math.min(100, Math.round(pct))), detail: detail ?? null } },
    });
  } catch (e) {
    logger.warn({ err: String(e), taskId }, 'progress update skipped');
  }
}

// ── AI overview (description, key findings, metrics, tables) ──────
// Written at the end of a successful run, from the run's REAL outputs: the
// extracted values, and the actual tables the parser found (titles, headers,
// a sample row). The model summarizes; it does not invent tables or figures.
// Any failure leaves overview null and the UI simply hides the panel.
// Returns true only when an AI call was actually made (for runStats).
async function generateOverview(taskId: string): Promise<boolean> {
  const task = await prisma.extractionTask.findUnique({
    where: { id: taskId },
    include: {
      fields: { orderBy: { order: 'asc' } },
      results: { include: { field: { select: { label: true } }, document: { select: { name: true } } } },
    },
  });
  if (!task) return false;
  const documentIds = (task.documentIds as string[]) || [];
  const docs = await prisma.document.findMany({
    where: { id: { in: documentIds }, workspaceId: task.workspaceId, deletedAt: null },
    select: { name: true },
  });

  // Real tables the parser found: title + header + one sample row each.
  const tables = await prisma.documentTable.findMany({
    where: { documentId: { in: documentIds } },
    orderBy: [{ documentId: 'asc' }, { order: 'asc' }],
    take: 12,
    select: { title: true, sheet: true, page: true, header: true, rows: { orderBy: { rowIndex: 'asc' }, take: 1, select: { cells: true } } },
  });

  const found = task.results
    .filter((r) => r.value != null)
    .slice(0, 25)
    .map((r) => `${r.field.label}: ${r.value}${r.unit ? ` ${r.unit}` : ''} (from ${r.document?.name ?? 'document'})`)
    .join('\n');
  const tableLines = tables
    .map((t) => {
      const header = Array.isArray(t.header) ? (t.header as unknown[]).join(', ') : '';
      const sample = t.rows[0] ? (t.rows[0].cells as unknown[]).slice(0, 5).join(' | ') : '';
      return `- ${t.title ?? t.sheet ?? 'Untitled table'}${t.page ? ` (page ${t.page})` : ''}${header ? ` — columns: ${header}` : ''}${sample ? ` — first row: ${sample}` : ''}`;
    })
    .join('\n');

  const res = await chatJson<{
    description: string;
    keyFindings?: string[];
    metrics?: { label: string; value: string }[];
    tables?: { title: string; note?: string }[];
  }>([
    {
      role: 'system',
      content: `${ANTI_INJECTION_RULES}\n\nYou summarize what an extraction run found in a borrower's documents. Respond with JSON: {"description": string, "keyFindings": string[], "metrics": [{"label": string, "value": string}], "tables": [{"title": string, "note": string}]}.\nRules: description = 2-3 plain sentences on what these documents are about (the facility, the company, the reporting period). keyFindings = 3-5 short factual findings grounded ONLY in the extracted values and table structures given. metrics = the actual extracted figures (label + value as extracted — do not convert, round, or invent). tables = the real tables found (use their given titles; note = one short phrase on what the table contains). Never invent a figure, table, or finding that is not in the input.`,
    },
    {
      role: 'user',
      content: `Documents: ${docs.map((d) => d.name).join(', ') || '(none)'}\nTask: ${task.name}\n\nExtracted values:\n${found || '(no values found)'}\n\nTables found by the parser:\n${tableLines || '(no tables detected)'}`,
    },
  ]);
  if (!res || typeof res.description !== 'string' || !res.description.trim()) return false;
  await prisma.extractionTask.update({
    where: { id: taskId },
    data: {
      overview: {
        description: res.description.trim(),
        keyFindings: Array.isArray(res.keyFindings) ? res.keyFindings.filter((f) => typeof f === 'string' && f.trim()).slice(0, 6) : [],
        metrics: Array.isArray(res.metrics)
          ? res.metrics.filter((m) => m && typeof m.label === 'string' && typeof m.value === 'string').slice(0, 12)
          : [],
        tables: Array.isArray(res.tables)
          ? res.tables.filter((t) => t && typeof t.title === 'string').slice(0, 12)
          : [],
        generatedAt: new Date().toISOString(),
      },
    },
  });
  return true;
}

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

  // Run transparency counters (see runStats written at completion).
  const runStart = Date.now();
  let aiCalls = 0;

  if (!hasAI()) {
    await prisma.extractionTask.update({
      where: { id: taskId },
      data: { status: 'FAILED', error: aiUnavailableMessage(), progress: Prisma.DbNull },
    });
    return;
  }

  const documentIds = (task.documentIds as string[]) || [];

  // Claim the run VISIBLY before any slow work: field auto-discovery is an
  // AI pass that can take 30s+ — without this the modal sits at "Queued 0%"
  // through it and looks stuck. firstRunAt is stamped exactly once — it marks
  // the first-ever run, which is what the "open starts it" model keys on.
  await prisma.extractionTask.update({ where: { id: taskId }, data: { status: 'RUNNING', error: null, overview: Prisma.DbNull, firstRunAt: task.firstRunAt ?? new Date() } });
  await setProgress(
    taskId,
    'PARSING',
    5,
    task.fields.length === 0
      ? 'Reading the documents and finding extractable fields'
      : documentIds.length === 1
        ? 'Reading the document structure'
        : `Reading ${documentIds.length} documents`,
  );

  // Fields are OPTIONAL. A task created with none runs auto-discovery: the
  // AI proposes fields from the documents' actual headings and table
  // structure, they are saved on the task, and extraction proceeds. A field
  // the documents don't contain still comes back as MISSING — never a
  // failure.
  if (task.fields.length === 0) {
    if (documentIds.length === 0) {
      await prisma.extractionTask.update({
        where: { id: taskId },
        data: { status: 'FAILED', error: 'No source documents selected.', progress: Prisma.DbNull },
      });
      return;
    }
    const discovered = await suggestFields(task.workspaceId, documentIds.slice(0, 3));
    aiCalls++;
    if (!discovered.length) {
      // Distinguish "documents have no text" (a processing problem — retry)
      // from "text exists but nothing extractable" (add fields manually).
      const anyText = await prisma.documentChunk.findFirst({
        where: { documentId: { in: documentIds }, text: { not: '' } },
        select: { id: true },
      });
      await prisma.extractionTask.update({
        where: { id: taskId },
        data: {
          status: 'FAILED',
          error: anyText
            ? 'Lumen could not detect extractable fields in these documents. Add fields manually and re-run.'
            : 'The selected documents contain no readable text. Retry processing from the Data Room, then re-run.',
          progress: Prisma.DbNull,
        },
      });
      return;
    }
    await setProgress(taskId, 'PARSING', 10, `Found ${discovered.length} fields to extract`);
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

  try {
    const docsTotal = Math.max(1, documentIds.length);
    const stepsTotal = Math.max(1, task.fields.length * docsTotal);
    let stepsDone = 0;

    for (const field of task.fields) {
      // Previous results for this field are replaced on re-run.
      await prisma.extractionResult.deleteMany({ where: { taskId, fieldId: field.id } });

      for (const documentId of documentIds) {
        const doc = await prisma.document.findFirst({
          where: { id: documentId, workspaceId: task.workspaceId, deletedAt: null, status: 'COMPLETED' },
          select: { id: true, name: true, tablesUnavailable: true },
        });
        stepsDone++;
        await setProgress(
          taskId,
          'EXTRACTING',
          12 + (stepsDone / stepsTotal) * 68,
          `Extracting “${field.label}”${doc ? ` from ${doc.name}` : ''}`,
        );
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
        let res: ExtractionResponse | null = null;

        if (chunks.length > 0) {
          res = await chatJson<ExtractionResponse>(
            [
              {
                role: 'system',
                content: `${ANTI_INJECTION_RULES}\n\nYou extract a single structured field from document evidence. Respond with JSON: {"value": string|null, "unit": string|null, "confidence": number 0-1, "evidence": [block numbers], "quote": string|null}. Set value to null when the evidence does not contain the field. Confidence reflects how directly the evidence states the value — never inflate it. "quote" is the exact span (max 300 characters) copied character-for-character from the cited evidence block that states the value — never paraphrase, never fabricate; null when value is null.`,
              },
              {
                role: 'user',
                content: `Field: ${field.label}${field.description ? ` — ${field.description}` : ''}\nType: ${field.type}\n\nEvidence:\n${buildContext(chunks)}`,
              },
            ],
            { schema: EXTRACTION_SCHEMA, schemaName: 'field_extraction' },
          );
          aiCalls++;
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

        // Transparency gates — every result explains itself in `note`:
        // quote verified → stored as proof for the reviewer; quote
        // unverifiable → discarded, confidence capped, reviewer warned;
        // unparseable model response → recorded instead of silently saving
        // an empty result; no evidence found → said plainly.
        const notes: string[] = [];
        let quote: string | null = null;
        if (doc.tablesUnavailable) {
          notes.push('Table parsing was unavailable for this document (parse service unreachable at upload time) — figures may come from prose text without table context.');
        }
        if (value != null && evidence) {
          if (res?.quote && verifyQuote(res.quote, evidence.text)) {
            quote = res.quote.trim().slice(0, 500);
          } else if (res?.quote) {
            notes.push('The model\u2019s quote could not be found verbatim in the cited evidence — verify this value manually.');
            confidence = Math.min(confidence, 0.5);
          } else {
            notes.push('No verbatim quote captured — verify this value manually.');
          }
        } else if (res == null && chunks.length > 0) {
          notes.push('The model returned an unparseable response for this field — no value was recorded. Re-extract to try again.');
        } else if (value == null && chunks.length === 0) {
          notes.push('No matching evidence was found in this document.');
        }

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
            quote,
            status: value != null && evidence ? 'NEEDS_REVIEW' : 'MISSING',
            note: notes.length ? notes.join(' ') : null,
          },
        });
      }
    }

    // Detect unit scales from document/table/page headers and annotate every
    // result with provenance + review flags before the human sees the queue.
    await setProgress(taskId, 'EVALUATING', 86, 'Checking units, scales and figure consistency');
    await enrichResultsWithScale(taskId);
    // Spec C1: post-extraction validation (component sums, balance-sheet
    // identity, unit/scale consistency, QoQ outliers) — flags land as notes
    // + flagged, so the review trust rule forces human ownership.
    await runPostExtractionValidation(task.workspaceId, taskId).catch((e) =>
      logger.warn({ err: String(e), taskId }, 'post-extraction validation skipped'),
    );

    await setProgress(taskId, 'FINISHING', 95, 'Writing the document overview');
    await generateOverview(taskId)
      .then((made) => {
        if (made) aiCalls++;
      })
      .catch((e) => logger.warn({ err: String(e), taskId }, 'overview generation skipped'));

    await setProgress(taskId, 'DONE', 100);
    // Run transparency: what this run actually did — shown in the detail
    // view so a reviewer can see the model, the AI-call count, the field
    // and document scope, and the duration. No black box.
    await prisma.extractionTask.update({
      where: { id: taskId },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        progress: { stage: 'DONE', pct: 100, detail: null },
        runStats: {
          model: config.ai.chatModel,
          aiCalls,
          fields: task.fields.length,
          documents: documentIds.length,
          durationMs: Date.now() - runStart,
          at: new Date().toISOString(),
        },
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Extraction failed';
    await prisma.extractionTask.update({ where: { id: taskId }, data: { status: 'FAILED', error: message, progress: Prisma.DbNull } });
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

  // Content fallback: a document can parse cleanly yet expose no detected
  // headings or tables (plain prose PDFs, flat spreadsheets, txt uploads).
  // The chunked text always exists after processing — sample it so
  // auto-discovery proposes fields from what the document actually says,
  // not just its skeleton. Without this the prompt arrives empty and a
  // correctly-cautious model answers "no fields", failing the run.
  let contentSample = '';
  if (headings.length === 0 && tables.length === 0) {
    const chunks = await prisma.documentChunk.findMany({
      where: { documentId: { in: ids } },
      take: 50, // creation order = document reading order; ~400 chars each
      select: { text: true, sheet: true },
    });
    contentSample = chunks
      .map((c) => `${c.sheet ? `[${c.sheet}] ` : ''}${c.text.slice(0, 400)}`)
      .join('\n---\n');
  }

  const res = await chatJson<{ fields: FieldSpec[] }>([
    {
      role: 'system',
      content:
        'You propose structured extraction fields for business documents. Only propose fields the document structure actually supports (headings, table columns, or clearly repeating data in the content). Respond with JSON {"fields":[{"key":"snake_case","label":"…","type":"text|number|currency|percent|date","description":"…"}]}. Max 12 fields.',
    },
    {
      role: 'user',
      content: `Document headings:\n${headings.map((h) => h.text).join('\n') || '(none)'}\n\nTables:\n${tableHint || '(none)'}${contentSample ? `\n\nContent sample:\n${contentSample}` : ''}`,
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
