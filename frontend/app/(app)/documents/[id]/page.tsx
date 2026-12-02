'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import useSWR from 'swr';
import {
  ArrowLeft, FileText, Download, MessagesSquare, ClipboardCheck,
  AlertTriangle, Table2, ChevronRight,
} from 'lucide-react';
import { api, ApiError } from '../../../../lib/api';
import { useWorkspace } from '../../../../lib/workspace';
import FileViewer from '../../../../components/FileViewer';
import {
  DocStatusBadge, DemoTag, EmptyState, LoadingBlock, formatBytes, formatDate, timeAgo,
} from '../../../../components/ui';

interface DocDetail {
  id: string; name: string; fileType: string; mimeType: string; sizeBytes: number;
  pageCount: number | null; status: string; error: string | null; isDemo: boolean; tablesUnavailable: boolean;
  uploadedAt: string; processedAt: string | null;
  supersededById: string | null;
  collection: { id: string; name: string } | null;
  owner: { id: string; firstName: string; lastName: string } | null;
  summary: {
    summary: string;
    keyFacts: { label: string; value: string; page?: number | null }[];
    figures: { label: string; value: string; unit?: string | null; page?: number | null }[];
    model: string;
  } | null;
  sections: { id: string; kind: string; headingPath: string[]; page: number | null; text: string; order: number }[];
  tables: { id: string; sheet: string | null; title: string | null; header: string[]; rows: { id: string; rowIndex: number; cells: string[] }[] }[];
  _count: { chunks: number; tables: number; sections: number };
}

export default function DocumentViewer() {
  const { id } = useParams<{ id: string }>();
  const { workspace, can } = useWorkspace();
  const wid = workspace?.workspace.id;
  const [tab, setTab] = useState<'summary' | 'text' | 'tables'>('summary');
  const [downloadError, setDownloadError] = useState<string | null>(null);
  // Signed, inline-serving URL for the viewer — fetched on load, refreshed on
  // remount when expired (the link is time-limited to 5 minutes).
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);

  // The documents router is workspace-scoped (/api/workspaces/:wid/documents)
  // — the bare /api/documents/:id form 404s.
  const { data, isLoading, error, mutate } = useSWR(
    wid && id ? `doc-${id}` : null,
    () => api<{ document: DocDetail; versions: { id: string; name: string; uploadedAt: string; sizeBytes: number }[] }>(`/api/workspaces/${wid}/documents/${id}`),
  );
  const doc = data?.document;
  const versions = data?.versions;

  useEffect(() => {
    if (!wid || !doc || doc.isDemo) return;
    let cancelled = false;
    setViewerUrl(null);
    api<{ url: string }>(`/api/workspaces/${wid}/documents/${doc.id}/download?inline=1`)
      .then((r) => { if (!cancelled) setViewerUrl(r.url); })
      .catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wid, doc?.id, doc?.isDemo]);

  async function makeCurrent(documentId: string, name: string) {
    if (!window.confirm(`Make “${name}” the current version? The version that is current now moves into the history.`)) return;
    try {
      await api(`/api/workspaces/${wid}/documents/${documentId}/make-current`, { method: 'POST' });
      await mutate();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Could not make this version current.');
    }
  }

  if (!wid || isLoading) return <main className="content"><LoadingBlock label="Loading document…" /></main>;
  if (error || !doc) {
    // The old page called EVERY failure "Document not found" — a backend
    // blip, an expired session, or the service restarting all looked like a
    // deleted document. Say what actually happened, with the matching
    // action: 404 → library, 401 → sign in, 5xx/network → retry.
    const status = error instanceof ApiError ? error.status : 0;
    const offline = status === 0; // fetch threw: backend unreachable / restarting
    const title = status === 404 ? 'Document not found'
      : status === 401 ? 'Session expired'
      : status === 403 ? 'No access to this document'
      : offline ? "Can't reach the Lumen service"
      : 'Something went wrong';
    const sub = status === 404 ? "It may have been deleted, or it belongs to a workspace you're no longer in."
      : status === 401 ? 'Sign in again to continue viewing documents.'
      : status === 403 ? 'Your role does not allow viewing this document.'
      : offline ? 'The backend did not respond — it may be restarting or down. This is usually back within a minute; try again.'
      : error instanceof Error ? error.message : 'Unexpected error.';
    return (
      <main className="content">
        <EmptyState icon={<FileText size={20} />} title={title}
          sub={sub}
          action={
            <div style={{ display: 'flex', gap: 8 }}>
              {status === 401 ? (
                <Link href="/sign-in" className="btn btn-primary btn-sm">Sign in</Link>
              ) : null}
              {offline ? (
                <button className="btn btn-primary btn-sm" onClick={() => mutate()}>Try again</button>
              ) : null}
              <Link href="/library" className="btn btn-secondary btn-sm"><ArrowLeft size={14} /> Back to library</Link>
            </div>
          } />
      </main>
    );
  }

  async function download() {
    setDownloadError(null);
    try {
      const res = await api<{ url: string }>(`/api/workspaces/${wid}/documents/${doc!.id}/download`);
      window.open(res.url, '_blank');
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Download unavailable.');
    }
  }

  // Explicit extraction trigger — uploading never auto-processes; the user
  // starts parsing (text, tables, structure, summary) when they want it.
  async function startExtraction() {
    setDownloadError(null);
    try {
      await api(`/api/workspaces/${wid}/documents/${doc!.id}/retry`, { method: 'POST' });
      await mutate();
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Could not start extraction.');
    }
  }

  // Group sections under their top heading.
  const headings: { heading: string; sections: typeof doc.sections }[] = [];
  for (const s of doc.sections) {
    const h = s.headingPath?.[0] ?? 'Document';
    const last = headings[headings.length - 1];
    if (last && last.heading === h) last.sections.push(s);
    else headings.push({ heading: h, sections: [s] });
  }

  return (
    <main className="content">
      {/* Header */}
      <div style={{ marginBottom: 20 }}>
        <Link href="/library" style={{ fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 5, marginBottom: 10, color: 'var(--text-muted)' }}>
          <ArrowLeft size={13} /> Library
        </Link>
        <div className="page-head" style={{ marginBottom: 0 }}>
          <div>
            <div className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              {doc.name} {doc.isDemo ? <DemoTag /> : null}
            </div>
            <div className="page-desc">
              {doc.collection ? `in ${doc.collection.name} · ` : ''}
              {doc.fileType.toUpperCase()} · {formatBytes(doc.sizeBytes)} ·
              {doc.pageCount ? ` ${doc.pageCount} pages` : ` ${typeNoun(doc.fileType)}`} ·
              uploaded {formatDate(doc.uploadedAt)} by {doc.owner ? `${doc.owner.firstName} ${doc.owner.lastName}`.trim() : '—'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <DocStatusBadge status={doc.status} />
            <Link className="btn btn-secondary" href={`/assistant?doc=${doc.id}`}><MessagesSquare size={14} /> Ask about this</Link>
            <Link className="btn btn-secondary" href={`/extraction?doc=${doc.id}`}><ClipboardCheck size={14} /> Extract data</Link>
            <button className="btn btn-secondary" onClick={download} disabled={doc.isDemo} title={doc.isDemo ? 'Demo documents have no original file' : 'Download original'}>
              <Download size={14} /> Download
            </button>
          </div>
        </div>
        {downloadError ? <div className="badge badge-warning" style={{ marginTop: 8 }}>{downloadError}</div> : null}
        {doc.supersededById ? (
          <div className="badge badge-warning" style={{ marginTop: 8, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            Older version — replaced by a newer upload
            {can('EDITOR') ? (
              <button className="btn btn-secondary btn-sm" onClick={() => makeCurrent(doc.id, doc.name)}>Make current</button>
            ) : null}
          </div>
        ) : null}
        {doc.tablesUnavailable ? (
          <div className="badge badge-warning" style={{ marginTop: 8 }} title="PDF parsed without the table service — table detection, cell references and region highlights are unavailable. Retry processing after the parse service is back to restore them.">
            ⚑ Tables unavailable — parsed without table detection
          </div>
        ) : null}
      </div>

      {/* The original file, opened in-app. Extraction results live below. */}
      {viewerUrl ? (
        <div className="card" style={{ marginBottom: 16, padding: 12 }}>
          <FileViewer url={viewerUrl} name={doc.name} />
        </div>
      ) : null}

      {doc.status === 'FAILED' ? (
        <div className="card card-pad" style={{ marginBottom: 16, display: 'flex', gap: 10, alignItems: 'flex-start' }}>
          <AlertTriangle size={16} color="var(--warning)" style={{ marginTop: 1 }} />
          <div>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>Processing failed</div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 3 }}>
              {doc.error ?? 'The document could not be processed.'}
              {doc.error?.toLowerCase().includes('ocr')
                ? ' Scanned/image-only PDFs need OCR, which this deployment does not include yet.'
                : ''}
            </div>
          </div>
        </div>
      ) : null}

      {doc.isDemo ? (
        <div className="card card-pad" style={{ marginBottom: 16, background: 'var(--blue-tint)', boxShadow: 'none' }}>
          <div style={{ fontSize: 13, color: 'var(--blue-text)' }}>
            <strong>Demo document.</strong> This is sample reference content — clearly distinct from your real uploads.
            Its structure, tables, and citations behave exactly like a real processed document.
          </div>
        </div>
      ) : null}

      {/* Version history — older versions this document superseded */}
      {versions && versions.length > 0 ? (
        <div className="card card-pad" style={{ marginBottom: 16 }}>
          <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 6 }}>Versions</div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 12 }}>
            This document replaced {versions.length} older version{versions.length === 1 ? '' : 's'} — same name, same folder.
            Older versions keep their extracted analysis and stay reachable.
          </div>
          <table className="table">
            <thead>
              <tr><th>Document</th><th>Uploaded</th><th>Size</th><th></th></tr>
            </thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.id}>
                  <td className="strong">
                    <Link href={`/documents/${v.id}`} style={{ color: 'inherit', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                      <FileText size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260, display: 'inline-block', verticalAlign: 'bottom' }}>{v.name}</span>
                    </Link>
                  </td>
                  <td style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{formatDate(v.uploadedAt)}</td>
                  <td style={{ fontSize: 12.5 }}>{formatBytes(v.sizeBytes)}</td>
                  <td style={{ textAlign: 'right' }}>
                    {can('EDITOR') ? (
                      <button className="btn btn-ghost btn-sm" title="Promote this older version to current"
                        onClick={() => makeCurrent(v.id, v.name)}>
                        Make current
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {['QUEUED', 'PROCESSING', 'UPLOADING'].includes(doc.status) ? (
        <div className="card card-pad" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <div className="spinner" />
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>Extraction in progress</div>
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Text, tables, and structure are being extracted for Extraction &amp; Review. This view fills in automatically.
            </div>
          </div>
          <DocStatusBadge status={doc.status} />
        </div>
      ) : null}

      {doc.status === 'STORED' ? (
        <div className="card card-pad" style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <FileText size={16} color="var(--text-muted)" />
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 14 }}>Stored — not processed</div>
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              The original file is kept here exactly as uploaded, nothing has been run against it. Start extraction to
              read out text, tables, and structure for the Assistant and Extraction &amp; Review.
            </div>
          </div>
          {can('EDITOR') ? (
            <button className="btn btn-secondary btn-sm" onClick={startExtraction} style={{ whiteSpace: 'nowrap' }}>
              <ClipboardCheck size={14} /> Start extraction
            </button>
          ) : null}
        </div>
      ) : null}

      {doc.status === 'COMPLETED' ? (
        <>
          <div className="tabs" style={{ marginBottom: 16 }}>
            <button className={`tab ${tab === 'summary' ? 'active' : ''}`} onClick={() => setTab('summary')}>Summary</button>
            <button className={`tab ${tab === 'text' ? 'active' : ''}`} onClick={() => setTab('text')}>Structure ({doc._count.sections})</button>
            <button className={`tab ${tab === 'tables' ? 'active' : ''}`} onClick={() => setTab('tables')}>Tables ({doc._count.tables})</button>
          </div>

          {tab === 'summary' ? (
            <div className="grid-2" style={{ gridTemplateColumns: '1.3fr 1fr' }}>
              <div className="card">
                <div className="card-header">
                  <div className="card-title">AI summary</div>
                  {doc.summary?.model ? <span className="card-sub mono">{doc.summary.model}</span> : null}
                </div>
                <div style={{ padding: 20, fontSize: 13.5, lineHeight: 1.65, color: 'var(--text-secondary)' }}>
                  {doc.summary?.summary ?? 'No summary available.'}
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div className="card">
                  <div className="card-header"><div className="card-title">Key facts</div></div>
                  <div style={{ padding: '8px 20px' }}>
                    {doc.summary?.keyFacts?.length ? doc.summary.keyFacts.map((f, i) => (
                      <div key={i} style={{
                        padding: '10px 0', borderBottom: i < doc.summary!.keyFacts.length - 1 ? '1px solid var(--border)' : 'none',
                        fontSize: 13.2, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12,
                      }}>
                        <span style={{ color: 'var(--text-secondary)' }}>{f.label}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, flexShrink: 0 }}>
                          <span className="mono" style={{ fontWeight: 600 }}>{f.value}</span>
                          {f.page ? <span className="badge">p.{f.page}</span> : null}
                        </span>
                      </div>
                    )) : (
                      <div style={{ padding: '14px 0', fontSize: 13, color: 'var(--text-muted)' }}>No key facts extracted.</div>
                    )}
                  </div>
                </div>
                <div className="card">
                  <div className="card-header">
                    <div className="card-title">Key figures</div>
                    <span className="card-sub">with source page</span>
                  </div>
                  <div style={{ padding: '8px 20px' }}>
                    {doc.summary?.figures?.length ? doc.summary.figures.map((f, i) => (
                      <div key={i} style={{
                        padding: '10px 0', borderBottom: i < doc.summary!.figures.length - 1 ? '1px solid var(--border)' : 'none',
                        fontSize: 13.2, display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12,
                      }}>
                        <span style={{ color: 'var(--text-secondary)' }}>{f.label}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, flexShrink: 0 }}>
                          <span className="mono" style={{ fontWeight: 640 }}>{f.value}{f.unit ? ` ${f.unit}` : ''}</span>
                          {f.page ? <span className="badge">p.{f.page}</span> : null}
                        </span>
                      </div>
                    )) : (
                      <div style={{ padding: '14px 0', fontSize: 13, color: 'var(--text-muted)' }}>No figures extracted.</div>
                    )}
                  </div>
                </div>
                <div className="card">
                  <div className="card-header"><div className="card-title">Provenance</div></div>
                  <div style={{ padding: 16, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, fontSize: 12.5 }}>
                    <Fact label="Sections" value={String(doc._count.sections)} />
                    <Fact label="Tables" value={String(doc._count.tables)} />
                    <Fact label="Passages indexed" value={String(doc._count.chunks)} />
                    <Fact label="Processed" value={doc.processedAt ? timeAgo(doc.processedAt) : '—'} />
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {tab === 'text' ? (
            <div className="card">
              {headings.length === 0 ? (
                <EmptyState icon={<FileText size={20} />} title="No extracted text"
                  sub="This document had no extractable text sections." />
              ) : (
                headings.map((group, gi) => (
                  <div key={gi}>
                    <div style={{
                      padding: '10px 20px', background: 'var(--sunken)', borderBottom: '1px solid var(--border)',
                      fontSize: 12, fontWeight: 650, letterSpacing: '0.02em', color: 'var(--text-secondary)',
                      display: 'flex', alignItems: 'center', gap: 8,
                    }}>
                      <ChevronRight size={12} /> {group.heading}
                    </div>
                    {group.sections.map((s) => (
                      <div key={s.id} style={{ padding: '14px 20px', borderBottom: '1px solid var(--border)' }}>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 5 }}>
                          {s.page ? `Page ${s.page}` : s.kind === 'HEADING' ? 'Heading' : 'Paragraph'}
                        </div>
                        <div style={{ fontSize: 13.5, lineHeight: 1.62, color: s.kind === 'HEADING' ? 'var(--text-primary)' : 'var(--text-secondary)', fontWeight: s.kind === 'HEADING' ? 640 : 400 }}>
                          {s.text}
                        </div>
                      </div>
                    ))}
                  </div>
                ))
              )}
            </div>
          ) : null}

          {tab === 'tables' ? (
            doc.tables.length === 0 ? (
              <div className="card">
                <EmptyState icon={<Table2 size={20} />} title="No tables found"
                  sub="Spreadsheet tables appear here with their sheets, headers, and rows." />
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                {doc.tables.map((t) => (
                  <div className="card" key={t.id}>
                    <div className="card-header">
                      <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <Table2 size={14} color="var(--text-muted)" /> {t.title ?? 'Table'}
                      </div>
                      {t.sheet ? <span className="badge badge-neutral">Sheet “{t.sheet}”</span> : null}
                    </div>
                    <div style={{ overflowX: 'auto' }}>
                      <table className="table" style={{ minWidth: 600 }}>
                        <thead><tr>{t.header.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
                        <tbody>
                          {t.rows.map((r) => (
                            <tr key={r.id}>{r.cells.map((c, i) => (
                              <td key={i} className={i === 0 ? 'strong' : ''} style={i > 0 ? { fontVariantNumeric: 'tabular-nums' } : undefined}>{c}</td>
                            ))}</tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )
          ) : null}
        </>
      ) : null}
    </main>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{label}</div>
      <div className="mono" style={{ marginTop: 2 }}>{value}</div>
    </div>
  );
}

// Sensible noun for the subtitle line — page counts for page-based files,
// the real kind for everything else (a .webp is an image, not a spreadsheet).
function typeNoun(fileType: string): string {
  const ext = (fileType || '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'heic', 'avif'].includes(ext)) return 'image';
  if (ext === 'pdf') return 'PDF';
  if (['xlsx', 'xls', 'xlsm', 'csv'].includes(ext)) return 'spreadsheet';
  if (['doc', 'docx'].includes(ext)) return 'Word document';
  if (['txt', 'md', 'log'].includes(ext)) return 'text file';
  return 'file';
}
