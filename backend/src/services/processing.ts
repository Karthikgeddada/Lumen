import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { logger } from '../logger';
import { getObject } from './storage';
import { parseDocument, SUPPORTED_EXTENSIONS } from './parsers';
import { chunksFromSections, chunksFromTable } from './chunker';
import { chatJson, embed, hasAI } from './ai';
import { estimateTokens } from '../utils';
import { enqueueOnce } from './queue';

// The full ingestion pipeline, run by the background worker:
//   1. fetch original file from object storage to a temp file
//   2. parse structure per format (pages, headings, tables, sheets, footnotes)
//   3. persist sections, tables + rows, and source-linked chunks
//   4. embed chunks (when an embedding model is configured)
//   5. generate an AI summary with key facts and figures (grounded)
//   6. set final status: COMPLETED / NEEDS_REVIEW / FAILED
// A document is never marked COMPLETED unless its content and chunks exist.

// Extraction gate: after a document reaches a terminal state, resolve any
// PENDING extraction task waiting on it. Under the first-open run model a
// task runs only after the user opens it — but if they opened it while its
// documents were still processing (the start route stamps startRequestedAt),
// the run fires here the moment every document completes, so one open is
// enough. Tasks never opened keep waiting; a task whose document died
// (failed, or needs review — e.g. scanned) fails fast with a clear reason.
async function settlePendingExtractions(workspaceId: string, documentId: string): Promise<void> {
  const pending = await prisma.extractionTask.findMany({
    where: { workspaceId, status: 'PENDING', deletedAt: null },
    select: { id: true, documentIds: true, firstRunAt: true, startRequestedAt: true },
  });
  for (const t of pending) {
    const ids = (t.documentIds as string[]) || [];
    if (!ids.includes(documentId)) continue;
    const notReady = await prisma.document.findMany({
      where: { id: { in: ids }, deletedAt: null, status: { notIn: ['COMPLETED', 'FAILED', 'NEEDS_REVIEW'] } },
      select: { status: true },
    });
    if (notReady.length > 0) continue; // still waiting on in-flight documents
    const blocked = await prisma.document.count({
      where: { id: { in: ids }, deletedAt: null, status: { in: ['FAILED', 'NEEDS_REVIEW'] } },
    });
    if (blocked > 0) {
      await prisma.extractionTask.update({
        where: { id: t.id },
        data: { status: 'FAILED', error: 'A source document could not be processed (failed, or needs review — e.g. scanned). Fix or replace the document, then use Re-extract.' },
      });
    } else if (!t.firstRunAt && t.startRequestedAt) {
      // The user already opened this task; its last document just became
      // ready — start the run now, no reopen needed. enqueueOnce dedupes
      // against a run the start route may have already queued.
      await enqueueOnce('RUN_EXTRACTION', { taskId: t.id });
    }
  }
}

export async function processDocument(documentId: string): Promise<void> {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    include: { workspace: { select: { id: true, storageUsedBytes: true } } },
  });
  if (!doc || doc.deletedAt) return;

  // Any-format Data Room: files whose type has no parser are stored as-is.
  // Mark them STORED instead of looping them through retries as FAILED —
  // this also short-circuits any stray PROCESS_DOCUMENT job for such a doc.
  if (!SUPPORTED_EXTENSIONS.includes(doc.fileType)) {
    await prisma.document.update({ where: { id: documentId }, data: { status: 'STORED', error: null } });
    return;
  }

  await prisma.document.update({ where: { id: documentId }, data: { status: 'PROCESSING', error: null } });

  const tmpPath = path.join(os.tmpdir(), `lumen-${documentId}.${doc.fileType}`);
  try {
    const buffer = await getObject(doc.storageKey);
    fs.writeFileSync(tmpPath, buffer);

    const parsed = await parseDocument(tmpPath, doc.fileType, doc.name.replace(/\.[^.]+$/, ''));

    // Scanned/image-only documents: no text could be extracted. Honest
    // NEEDS_REVIEW instead of pretending to understand the file.
    if (parsed.ocrRequired && parsed.sections.length === 0 && parsed.tables.length === 0) {
      await prisma.document.update({
        where: { id: documentId },
        data: {
          status: 'NEEDS_REVIEW',
          error: 'No extractable text found. This appears to be a scanned/image-only document; OCR is required to process it further.',
        },
      });
      // Terminal state for this run: pending extractions waiting on this
      // document can never start — resolve them instead of hanging.
      await settlePendingExtractions(doc.workspaceId, documentId).catch((e) =>
        logger.warn({ err: String(e), documentId }, 'pending extraction trigger skipped'),
      );
      return;
    }

    // Replace any previous extraction (retry path).
    await prisma.documentSection.deleteMany({ where: { documentId } });
    await prisma.documentTable.deleteMany({ where: { documentId } });
    await prisma.documentChunk.deleteMany({ where: { documentId } });
    await prisma.documentSummary.deleteMany({ where: { documentId } });

    // Sections
    if (parsed.sections.length) {
      await prisma.documentSection.createMany({
        data: parsed.sections.slice(0, 20000).map((s) => ({
          documentId,
          kind: s.kind,
          level: s.level ?? null,
          headingPath: s.headingPath,
          page: s.page,
          order: s.order,
          text: s.text,
        })),
      });
    }

    // Tables + rows
    const tableIdByIndex = new Map<number, string>();
    for (let i = 0; i < parsed.tables.length; i++) {
      const t = parsed.tables[i];
      const created = await prisma.documentTable.create({
        data: {
          documentId,
          sheet: t.sheet ?? null,
          title: t.title ?? null,
          page: t.page ?? null,
          order: t.order,
          header: (t.header as unknown) ?? undefined,
          pageWidth: t.pageWidth ?? null,
          pageHeight: t.pageHeight ?? null,
          bbox: (t.bbox as unknown as Prisma.InputJsonValue) ?? undefined,
          contextAbove: (t.contextAbove as unknown as Prisma.InputJsonValue) ?? undefined,
        },
      });
      tableIdByIndex.set(i, created.id);
      if (t.rows.length) {
        await prisma.documentTableRow.createMany({
          data: t.rows.slice(0, 10000).map((r) => ({ tableId: created.id, rowIndex: r.rowIndex, cells: r.cells as Prisma.InputJsonValue })),
        });
      }
    }

    // Chunks
    const drafts = [
      ...chunksFromSections(parsed),
      ...parsed.tables.flatMap((t, i) => chunksFromTable(t, i)),
    ];
    if (!drafts.length) throw new Error('Parsing produced no readable content.');

    const tableIdOf = (d: (typeof drafts)[number]) =>
      d.tableIndex != null ? tableIdByIndex.get(d.tableIndex) ?? null : null;

    const createdChunks: string[] = [];
    for (let i = 0; i < drafts.length; i += 200) {
      const batch = drafts.slice(i, i + 200);
      const res = await prisma.documentChunk.createMany({
        data: batch.map((d) => ({
          documentId,
          page: d.page,
          sheet: d.sheet,
          headingPath: d.headingPath,
          tableId: tableIdOf(d) ?? null,
          kind: d.kind,
          text: d.text,
          tokenEstimate: estimateTokens(d.text),
          regions: (d.regions as unknown as Prisma.InputJsonValue) ?? undefined,
        })),
      });
      void res;
    }

    // Embeddings (optional — keyword retrieval still works without them)
    if (hasAI()) {
      try {
        const rows = await prisma.documentChunk.findMany({
          where: { documentId },
          select: { id: true, text: true },
          take: 2000,
        });
        for (let i = 0; i < rows.length; i += 64) {
          const batch = rows.slice(i, i + 64);
          const vectors = await embed(batch.map((c) => c.text));
          await Promise.all(
            batch.map((c, j) =>
              prisma.documentChunk.update({
                where: { id: c.id },
                data: { embedding: vectors[j] as unknown as object },
              }),
            ),
          );
        }
        // Mirror the Json embeddings into the pgvector column (indexed HNSW
        // cosine search) — the Json column stays the source of truth. Rows
        // whose dims don't match 384 are skipped, never errored.
        await prisma.$executeRaw`
          UPDATE "DocumentChunk"
          SET "emb" = ("embedding"::text)::vector
          WHERE "documentId" = ${documentId}
            AND "emb" IS NULL
            AND "embedding" IS NOT NULL
            AND jsonb_array_length("embedding") = 384
        `;
      } catch (e) {
        logger.warn({ err: String(e), documentId }, 'embedding skipped');
      }
    }

    // Grounded summary with key facts and figures
    if (hasAI()) {
      try {
        const sample = drafts.slice(0, 24).map((d) => d.text.slice(0, 500)).join('\n---\n');
        const summary = await chatJson<{
          summary: string;
          keyFacts: { label: string; value: string; page?: number }[];
          figures: { label: string; value: string; unit?: string; page?: number }[];
        }>([
          {
            role: 'system',
            content:
              'Summarize business documents factually. Use ONLY facts present in the provided excerpts; include page numbers only when the excerpt states them. Omit anything you are unsure about.',
          },
          { role: 'user', content: `Document: ${doc.name}\nExcerpts:\n${sample}` },
        ]);
        if (summary?.summary) {
          await prisma.documentSummary.create({
            data: {
              documentId,
              summary: summary.summary,
              keyFacts: (summary.keyFacts ?? []) as unknown as object,
              figures: (summary.figures ?? []) as unknown as object,
              model: 'ai',
            },
          });
        }
      } catch (e) {
        logger.warn({ err: String(e), documentId }, 'summary skipped');
      }
    }

    await prisma.document.update({
      where: { id: documentId },
      data: {
        status: 'COMPLETED',
        pageCount: parsed.pageCount,
        tablesUnavailable: parsed.tablesUnavailable ?? false,
        processedAt: new Date(),
        error: null,
      },
    });

    await prisma.notification.create({
      data: {
        userId: doc.ownerId,
        workspaceId: doc.workspaceId,
        kind: 'document.completed',
        title: `“${doc.name}” is ready`,
        body: 'Processing completed — the document is now searchable and ready for the assistant.',
        link: `/library/${documentId}`,
      },
    });

    // Extraction gate (opt-in model): a PENDING extraction task was created
    // with at least one document that still had to be processed. This
    // completion may make its document set fully processed — start the run.
    // Never let this break document completion — best effort only.
    await settlePendingExtractions(doc.workspaceId, documentId).catch((e) =>
      logger.warn({ err: String(e), documentId }, 'pending extraction trigger skipped'),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Processing failed';
    await prisma.document.update({ where: { id: documentId }, data: { status: 'FAILED', error: message } });
    // Terminal state for this run: pending extractions waiting on this
    // document can never start — resolve them instead of hanging.
    await settlePendingExtractions(doc.workspaceId, documentId).catch((e) =>
      logger.warn({ err: String(e), documentId }, 'pending extraction trigger skipped'),
    );
    logger.error({ err, documentId }, 'document processing failed');
    throw err;
  } finally {
    fs.rm(tmpPath, { force: true }, () => undefined);
  }
}
