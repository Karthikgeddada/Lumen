'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import {
  ClipboardCheck, Plus, Play, Download, Trash2, RotateCcw, Sparkles, ArrowRight, FileText,
} from 'lucide-react';
import { api } from '../../../lib/api';
import { useWorkspace } from '../../../lib/workspace';
import {
  Confidence, EmptyState, ErrorBanner, Field, LoadingBlock, Modal,
  formatDate, timeAgo,
} from '../../../components/ui';

interface Task {
  id: string; name: string; status: string; error: string | null;
  createdAt: string; completedAt: string | null;
  firstRunAt: string | null;
  documentIds: string[];
  _count: { fields: number } & Record<string, unknown>;
}
interface Template {
  id: string; name: string; description: string | null;
  fields: { key: string; label: string; type: string; description?: string }[];
}
interface Doc { id: string; name: string; status: string; isDemo: boolean }

// Overwrite guard: a stored figure that differs from the incoming one is
// skipped (never silently overwritten) and reported here.
interface IngestConflict {
  entity: string; metric: string; period: string;
  existingValue: number; existingDerivation: string; existingSourceDocumentId: string | null;
  newValue: number; newSourceDocumentId: string | null;
}
interface IngestResponse { ok: boolean; entityId: string | null; created: number; refused: number; conflicts: IngestConflict[] }

interface ExtractField { key: string; label: string; type: 'text' | 'number' | 'currency' | 'percent' | 'date'; description?: string }

const RESULT_STATUS: Record<string, { label: string; cls: string }> = {
  VERIFIED: { label: 'Verified', cls: 'badge-success' },
  NEEDS_REVIEW: { label: 'Needs review', cls: 'badge-warning' },
  REJECTED: { label: 'Rejected', cls: 'badge-error' },
  MISSING: { label: 'Not found', cls: 'badge-neutral' },
};

const TASK_STATUS: Record<string, { label: string; cls: string }> = {
  PENDING: { label: 'Queued', cls: 'badge-neutral' },
  RUNNING: { label: 'Running', cls: 'badge-blue' },
  COMPLETED: { label: 'Completed', cls: 'badge-success' },
  FAILED: { label: 'Failed', cls: 'badge-error' },
};

export default function Extraction() {
  const { workspace, can } = useWorkspace();
  const wid = workspace?.workspace.id;

  const [createOpen, setCreateOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  const { data, isLoading, mutate } = useSWR(
    wid ? `ext-${wid}` : null,
    () => api<{ tasks: Task[] }>(`/api/workspaces/${wid}/extractions`),
    { refreshInterval: 10000 },
  );

  return (
    <main className="content">
      <div className="page-head">
        <div>
          <div className="page-title">Extraction & Review</div>
          <div className="page-desc">Turn borrower documents into structured, citable financial data — every value with its source page, sheet, or cell.</div>
        </div>
        <button className="btn btn-primary" onClick={() => setCreateOpen(true)} disabled={!can('EDITOR')}>
          <Plus size={15} /> New extraction
        </button>
      </div>

      {listError ? (
        <div style={{ marginBottom: 12 }}><ErrorBanner message={listError} /></div>
      ) : null}

      {isLoading ? <LoadingBlock /> : !data || data.tasks.length === 0 ? (
        <div className="card">
          <EmptyState
            icon={<ClipboardCheck size={20} />}
            title="No extractions yet"
            sub="Define fields — or start from a template — and Lumen will find each value across your documents, with confidence scores and evidence you can verify."
            action={can('EDITOR') ? (
              <button className="btn btn-primary" onClick={() => setCreateOpen(true)}><Plus size={15} /> Create your first extraction</button>
            ) : undefined}
          />
        </div>
      ) : (
        <div className="card">
          <table className="table">
            <thead><tr><th>Extraction</th><th>Documents</th><th>Fields</th><th>Status</th><th>Needs review</th><th>Created</th><th></th></tr></thead>
            <tbody>
              {data.tasks.map((t) => {
                const needsReview = Number((t._count as { results?: number }).results ?? 0);
                return (
                  <tr key={t.id}>
                    <td className="strong">
                      <button className="btn btn-ghost btn-sm" style={{ padding: 0, fontWeight: 600, color: 'var(--text-primary)' }}
                        onClick={() => setDetailId(t.id)}>{t.name}</button>
                    </td>
                    <td>{(t.documentIds as string[]).length}</td>
                    <td>{t._count.fields}</td>
                    <td>{t.status === 'PENDING' && !t.firstRunAt
                      ? <span className="badge badge-neutral">Not started</span>
                      : <span className={`badge ${TASK_STATUS[t.status]?.cls ?? 'badge-neutral'}`}>{TASK_STATUS[t.status]?.label ?? t.status}</span>}</td>
                    <td>{needsReview > 0 ? <span className="badge badge-warning">{needsReview} to review</span> : <span style={{ color: 'var(--text-muted)' }}>—</span>}</td>
                    <td style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{timeAgo(t.createdAt)}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {can('EDITOR') ? (
                        <>
                          {!(t.status === 'PENDING' && !t.firstRunAt) ? (
                            <button className="btn btn-ghost btn-sm" title="Re-extract — runs the extraction again and replaces the previous results"
                              onClick={async () => {
                                setListError(null);
                                try {
                                  await api(`/api/extraction-tasks/${t.id}/rerun`, { method: 'POST' });
                                  mutate();
                                } catch (err) {
                                  setListError(err instanceof Error ? err.message : 'Re-extract failed.');
                                }
                              }}>
                              <RotateCcw size={13} />
                            </button>
                          ) : null}
                          <button className="btn btn-ghost btn-sm" title="Delete"
                            onClick={async () => {
                              if (!window.confirm(`Delete extraction "${t.name}"? Its fields and results are removed. This cannot be undone.`)) return;
                              setListError(null);
                              try {
                                await api(`/api/extraction-tasks/${t.id}`, { method: 'DELETE' });
                                mutate();
                              } catch (err) {
                                setListError(err instanceof Error ? err.message : 'Delete failed.');
                              }
                            }}>
                            <Trash2 size={13} />
                          </button>
                        </>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <CreateExtraction
        open={createOpen} onClose={() => setCreateOpen(false)} workspaceId={wid} canEdit={can('EDITOR')}
        onCreated={(id) => { setCreateOpen(false); setDetailId(id); mutate(); }}
      />

      <TaskDetail taskId={detailId} onClose={() => { setDetailId(null); mutate(); }} canEdit={can('EDITOR')} canReview={can('REVIEWER')} />
    </main>
  );
}

// ── Create extraction ───────────────────────────────────────────
function CreateExtraction({ open, onClose, workspaceId, canEdit, onCreated }: {
  open: boolean; onClose: () => void; workspaceId?: string; canEdit: boolean;
  onCreated: (id: string) => void;
}) {
  const [name, setName] = useState('');
  const [fields, setFields] = useState<ExtractField[]>([]);
  const [docIds, setDocIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data: tplData } = useSWR(open && workspaceId ? `tpl-${workspaceId}` : null,
    () => api<{ templates: Template[] }>(`/api/workspaces/${workspaceId}/extractions/templates`));
  // Both processed and Stored documents can be selected — a Stored pick is
  // processed first (that's the user asking for it). The extraction run
  // itself starts the first time the task is opened.
  const { data: docData } = useSWR(open && workspaceId ? `docs-${workspaceId}-done` : null,
    () => api<{ documents: Doc[] }>(`/api/workspaces/${workspaceId}/documents?status=COMPLETED`));
  const { data: storedData } = useSWR(open && workspaceId ? `docs-${workspaceId}-stored` : null,
    () => api<{ documents: Doc[] }>(`/api/workspaces/${workspaceId}/documents?status=STORED`));
  const [suggestDoc, setSuggestDoc] = useState('');
  const [suggestBusy, setSuggestBusy] = useState(false);
  const allDocs = [...(docData?.documents ?? []), ...(storedData?.documents ?? [])];

  function useTemplate(t: Template) {
    setName(t.name);
    setFields(t.fields.map((f) => ({ key: f.key, label: f.label, type: f.type as ExtractField['type'], description: f.description })));
  }

  async function create() {
    setBusy(true); setError(null);
    try {
      const res = await api<{ task: { id: string } }>(`/api/workspaces/${workspaceId}/extractions`, {
        method: 'POST',
        body: { name, documentIds: docIds, fields },
      });
      onCreated(res.task.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the extraction.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="New extraction" width={620}>
      <ErrorBanner message={error} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <Field label="Extraction name">
          <input className="input" placeholder="e.g. “Credit agreement terms — Q4”" value={name}
            onChange={(e) => setName(e.target.value)} maxLength={120} />
        </Field>

        {tplData?.templates?.length ? (
          <div>
            <div className="nav-label" style={{ padding: 0 }}>Start from a template</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {tplData.templates.map((t) => (
                <button key={t.id} className="btn btn-secondary btn-sm" onClick={() => useTemplate(t)}>
                  <FileText size={13} /> {t.name}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <Field label="Source documents" hint="Stored documents are fine — they're processed first; the extraction starts the first time you open the task.">
          <div className="card" style={{ maxHeight: 180, overflowY: 'auto', padding: 6 }}>
            {allDocs.length === 0 ? (
              <div style={{ padding: 14, fontSize: 13, color: 'var(--text-muted)', textAlign: 'center' }}>
                No documents yet — upload some in the Data Room first.
              </div>
            ) : allDocs.map((d) => (
              <label key={d.id} className="nav-item" style={{ cursor: 'pointer' }}>
                <input type="checkbox" checked={docIds.includes(d.id)} style={{ accentColor: 'var(--blue)' }}
                  onChange={(e) => setDocIds(e.target.checked ? [...docIds, d.id] : docIds.filter((x) => x !== d.id))} />
                <span style={{ flex: 1, fontSize: 13 }}>{d.name}</span>
                {d.status === 'STORED' ? <span className="badge badge-neutral">Stored — processed first</span> : null}
              </label>
            ))}
          </div>
        </Field>

        <div>
          <div className="nav-label" style={{ padding: 0, marginBottom: 6 }}>Fields to extract ({fields.length})</div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', padding: '0 0 8px', lineHeight: 1.5 }}>
            Optional — the documents are the only requirement. Leave this empty and Lumen decides what's extractable;
            anything a document doesn't contain comes back as “Not found”, never a failure.
          </div>
          {fields.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {fields.map((f, i) => (
                <div key={i} className="card" style={{ padding: 10, boxShadow: 'none', background: 'var(--sunken)' }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input className="input" style={{ flex: 1.4 }} placeholder="Label (e.g. Interest rate)" value={f.label}
                      onChange={(e) => setFields(fields.map((x, j) => j === i ? { ...x, label: e.target.value } : x))} />
                    <select className="select" style={{ width: 110 }} value={f.type}
                      onChange={(e) => setFields(fields.map((x, j) => j === i ? { ...x, type: e.target.value as ExtractField['type'] } : x))}>
                      <option value="text">Text</option>
                      <option value="number">Number</option>
                      <option value="currency">Currency</option>
                      <option value="percent">Percent</option>
                      <option value="date">Date</option>
                    </select>
                    <button className="btn btn-ghost btn-sm" style={{ padding: '0 6px' }}
                      onClick={() => setFields(fields.filter((_, j) => j !== i))}>×</button>
                  </div>
                  <input className="input" style={{ marginTop: 6, fontSize: 12.5 }}
                    placeholder="Hint (optional) — how to find it, e.g. “the all-in rate in the pricing grid”"
                    value={f.description ?? ''}
                    onChange={(e) => setFields(fields.map((x, j) => j === i ? { ...x, description: e.target.value || undefined } : x))} />
                </div>
              ))}
            </div>
          ) : null}
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button className="btn btn-secondary btn-sm"
              onClick={() => setFields([...fields, { key: `field_${Date.now()}`, label: '', type: 'text' }])}>
              <Plus size={13} /> Add field
            </button>
            {allDocs.some((d) => d.status === 'COMPLETED') ? (
              <>
                <select className="select" style={{ width: 'auto', maxWidth: 260, fontSize: 12.5 }} value={suggestDoc}
                  onChange={(e) => setSuggestDoc(e.target.value)}>
                  <option value="">Suggest fields from…</option>
                  {allDocs.filter((d) => d.status === 'COMPLETED').map((d) => (
                    <option key={d.id} value={d.id}>{d.name}</option>
                  ))}
                </select>
                <button className="btn btn-secondary btn-sm" disabled={!suggestDoc || suggestBusy}
                  onClick={async () => {
                    setSuggestBusy(true); setError(null);
                    try {
                      const res = await api<{ fields: ExtractField[] }>(`/api/workspaces/${workspaceId}/extractions/suggest-fields`, {
                        method: 'POST',
                        body: { documentId: suggestDoc },
                      });
                      const existing = new Set(fields.map((f) => f.label.trim().toLowerCase()));
                      const fresh = res.fields
                        .filter((f) => !existing.has(f.label.trim().toLowerCase()))
                        .map((f) => ({ key: f.key, label: f.label, type: f.type as ExtractField['type'], description: f.description }));
                      setFields([...fields, ...fresh]);
                    } catch (err) {
                      setError(err instanceof Error ? err.message : 'Could not suggest fields.');
                    } finally {
                      setSuggestBusy(false);
                    }
                  }}>
                  <Sparkles size={13} /> {suggestBusy ? 'Thinking…' : 'Suggest'}
                </button>
              </>
            ) : null}
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={create}
            disabled={busy || !name.trim() || docIds.length === 0}>
            {busy ? 'Starting…' : <><Play size={14} /> {fields.length ? 'Run extraction' : 'Run — auto-detect fields'}</>}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── Task detail with results review ───────────────────────────────
interface ScaleInfo {
  multiplier: number | null;
  appliedFrom: string | null;
  provenance: { label: string | null; headerText: string | null; from: string | null; page: number | null; tableId: string | null } | null;
  flags: string[];
  nonScalable: string | null;
}
interface Result {
  id: string; fieldId: string; documentId: string; value: string | null; unit: string | null;
  confidence: number | null; status: string; page: number | null; sheet: string | null;
  cell: string | null; excerpt: string | null; quote: string | null; flagged: boolean; note: string | null; scale: ScaleInfo | null;
  field: { key: string; label: string; type: string };
  document: { id: string; name: string };
}

interface Overview {
  description: string;
  keyFindings: string[];
  metrics: { label: string; value: string }[];
  tables: { title: string; note?: string }[];
  generatedAt?: string;
}
interface Progress { stage: string; pct: number; detail: string | null }

// Pipeline the detail view shows while a run is live.
const STAGES: { key: string; label: string }[] = [
  { key: 'QUEUED', label: 'Queued' },
  { key: 'PARSING', label: 'Parsing' },
  { key: 'EXTRACTING', label: 'Extracting' },
  { key: 'EVALUATING', label: 'Evaluating' },
  { key: 'FINISHING', label: 'Almost ready' },
  { key: 'DONE', label: 'Done' },
];

function ProgressPipeline({ progress, status, pendingStart }: { progress: Progress | null; status: string; pendingStart?: boolean }) {
  if (!progress && status !== 'PENDING' && status !== 'RUNNING') return null;
  const stageIdx = Math.max(0, STAGES.findIndex((s) => s.key === progress?.stage));
  const done = status === 'COMPLETED';
  return (
    <div className="card" style={{ marginBottom: 14, padding: '14px 16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 10 }}>
        <div className="strong">{done ? 'Extraction complete' : 'Working on your documents…'}</div>
        <div className="mono" style={{ fontSize: 12.5 }}>{done ? 100 : progress?.pct ?? 0}%</div>
      </div>
      <div style={{ height: 6, background: 'var(--sunken)', borderRadius: 4, overflow: 'hidden' }}>
        <div style={{
          height: '100%', width: `${done ? 100 : progress?.pct ?? 4}%`,
          background: 'var(--accent, #2563eb)', borderRadius: 4,
          transition: 'width .6s ease',
          animation: done ? undefined : 'lumen-pulse 1.6s ease-in-out infinite',
        }} />
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10, flexWrap: 'wrap', gap: 6 }}>
        {STAGES.map((s, i) => (
          <span key={s.key} style={{
            fontSize: 12, display: 'flex', alignItems: 'center', gap: 4,
            color: (i < stageIdx || done) ? 'var(--success)' : i === stageIdx ? 'var(--accent, #2563eb)' : 'var(--text-muted)',
            fontWeight: i === stageIdx && !done ? 600 : 400,
          }}>
            {(i < stageIdx || done) ? '✓' : i === stageIdx ? '●' : '○'} {s.label}
          </span>
        ))}
      </div>
      {!done ? (
        <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 8 }}>
          {progress?.detail ?? (pendingStart
            ? 'The extraction starts automatically as soon as its documents finish processing.'
            : 'Waiting for an extraction worker — usually starts within a few seconds…')}
        </div>
      ) : null}
      <style>{'@keyframes lumen-pulse { 0%,100% { opacity: 1 } 50% { opacity: .55 } }'}</style>
    </div>
  );
}

function TaskOverview({ overview }: { overview: Overview }) {
  return (
    <div className="card" style={{ marginBottom: 14, padding: '16px 18px', background: 'var(--sunken)', boxShadow: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
        <Sparkles size={14} color="var(--accent, #2563eb)" />
        <span className="strong">AI overview</span>
      </div>
      <p style={{ fontSize: 13.5, lineHeight: 1.6, margin: '0 0 12px' }}>{overview.description}</p>
      {overview.keyFindings?.length ? (
        <>
          <div className="strong" style={{ fontSize: 12.5, marginBottom: 6 }}>Key findings</div>
          <ul style={{ margin: '0 0 12px', paddingLeft: 18 }}>
            {overview.keyFindings.map((f, i) => <li key={i} style={{ fontSize: 13, lineHeight: 1.55 }}>{f}</li>)}
          </ul>
        </>
      ) : null}
      {overview.metrics?.length ? (
        <>
          <div className="strong" style={{ fontSize: 12.5, marginBottom: 6 }}>Metrics extracted</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
            {overview.metrics.map((m, i) => (
              <span key={i} className="badge badge-neutral" style={{ fontSize: 12 }}>
                {m.label}: <span className="mono strong">{m.value}</span>
              </span>
            ))}
          </div>
        </>
      ) : null}
      {overview.tables?.length ? (
        <>
          <div className="strong" style={{ fontSize: 12.5, marginBottom: 6 }}>Tables found in the documents</div>
          {overview.tables.map((t, i) => (
            <div key={i} style={{ fontSize: 13, lineHeight: 1.55 }}>
              • <span className="strong">{t.title}</span>{t.note ? ` — ${t.note}` : ''}
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}

function TaskDetail({ taskId, onClose, canEdit, canReview }: {
  taskId: string | null; onClose: () => void; canEdit: boolean; canReview: boolean;
}) {
  const [editing, setEditing] = useState<Result | null>(null);
  const [editValue, setEditValue] = useState('');
  const [ingestConflicts, setIngestConflicts] = useState<IngestConflict[] | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  // Review triage: with many fields × documents, isolate the rows that need
  // a human decision instead of scrolling the full result table.
  const [onlyReview, setOnlyReview] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  const [startNote, setStartNote] = useState<string | null>(null);
  // First-open run model: opening a never-run task starts its first (and
  // only automatic) run. The ref keeps this strictly once per open — every
  // later open only displays the stored run info; Re-extract re-runs.
  const startedRef = useRef<string | null>(null);

  const { data, mutate } = useSWR(taskId, (id: string) =>
    api<{ task: { id: string; name: string; status: string; error: string | null; firstRunAt: string | null; progress: Progress | null; overview: Overview | null; runStats: { model: string; aiCalls: number; fields: number; documents: number; durationMs: number } | null; fields: { id: string; label: string }[]; results: Result[] } }>(`/api/extraction-tasks/${id}`),
    // While the run is live, poll fast so the progress pipeline moves;
    // settled tasks get the normal slow refresh.
    { refreshInterval: (latest) => (!latest?.task || latest.task.status === 'PENDING' || latest.task.status === 'RUNNING' ? 2500 : 12000) },
  );
  const task = data?.task;

  // First-open run model: opening a never-run task starts its first (and
  // only automatic) run. The ref keeps this strictly once per open — every
  // later open only displays the stored run info; Re-extract re-runs.
  useEffect(() => {
    setStartNote(null);
    if (!taskId || !canEdit) return;
    const t = data?.task;
    if (!t || t.id !== taskId || t.status !== 'PENDING' || t.firstRunAt) return;
    if (startedRef.current === taskId) return;
    startedRef.current = taskId;
    api<{ started: boolean; reason?: string }>(`/api/extraction-tasks/${taskId}/start`, { method: 'POST' })
      .then((res) => {
        if (!res.started && res.reason === 'documents-processing') {
          setStartNote('Source documents are still processing — the extraction will start automatically as soon as they are ready.');
        }
        mutate();
      })
      .catch(() => { startedRef.current = null; });
  }, [taskId, data?.task, canEdit, mutate]);

  async function setReview(result: Result, patch: Partial<Pick<Result, 'status' | 'value' | 'flagged'>>) {
    setDetailError(null);
    try {
      await api(`/api/extraction-results/${result.id}`, { method: 'PATCH', body: patch });
      mutate();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Could not update the result.');
    }
  }

  // Authorized download via the API client (Bearer header) — a plain link to
  // the API URL would send no Authorization header and always 401.
  async function exportXlsx() {
    setExporting(true); setDetailError(null);
    try {
      const blob = await api<Blob>(`/api/extraction-tasks/${taskId}/export?format=xlsx`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${task?.name || 'extraction'}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExporting(false);
    }
  }

  async function rerunTask() {
    setRerunning(true); setDetailError(null);
    try {
      await api(`/api/extraction-tasks/${taskId}/rerun`, { method: 'POST' });
      mutate(); // status flips to PENDING; the progress pipeline takes over
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Re-run failed.');
    } finally {
      setRerunning(false);
    }
  }

  const results = task?.results ?? [];
  const reviewCount = results.filter((r) => r.status === 'NEEDS_REVIEW').length;
  const shownResults = onlyReview ? results.filter((r) => r.status === 'NEEDS_REVIEW') : results;

  return (
    <Modal open={!!taskId} onClose={onClose} title={task?.name ?? 'Extraction'} width={760}>
      {!task ? <LoadingBlock /> : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
            {task.status === 'PENDING' && !task.firstRunAt ? (
              <span className="badge badge-neutral">Not started</span>
            ) : (
              <span className={`badge ${TASK_STATUS[task.status]?.cls ?? 'badge-neutral'}`}>
                {TASK_STATUS[task.status]?.label ?? task.status}
              </span>
            )}
            <span className="card-sub">
              {results.length} values across {task.fields.length} fields
              {reviewCount > 0 ? ` · ${reviewCount} need${reviewCount === 1 ? 's' : ''} review` : ''}
              {' · verified values sync to analytics automatically'}
            </span>
            {task.runStats ? (
              <span
                className="badge badge-neutral"
                style={{ fontSize: 11 }}
                title={`Run details: ${task.runStats.aiCalls} AI calls · ${task.runStats.fields} fields × ${task.runStats.documents} documents · ${Math.round(task.runStats.durationMs / 1000)}s`}
              >
                {task.runStats.model} · {task.runStats.aiCalls} AI calls ·{' '}
                {task.runStats.durationMs >= 60000
                  ? `${Math.round(task.runStats.durationMs / 60000)}m`
                  : `${Math.max(1, Math.round(task.runStats.durationMs / 1000))}s`}
              </span>
            ) : null}
            <button className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto' }} onClick={exportXlsx} disabled={exporting}>
              <Download size={13} /> {exporting ? 'Exporting…' : 'Export'}
            </button>
            {canEdit && (task.status === 'COMPLETED' || task.status === 'FAILED') ? (
              <button className="btn btn-secondary btn-sm" onClick={rerunTask} disabled={rerunning}
                title="Re-extract — runs the extraction again and replaces the previous results">
                <RotateCcw size={13} /> {rerunning ? 'Re-extracting…' : 'Re-extract'}
              </button>
            ) : null}
            {canEdit ? (
              <button className="btn btn-secondary btn-sm" onClick={async () => {
                setDetailError(null);
                try {
                  const res = await api<IngestResponse>(`/api/extraction-tasks/${task.id}/ingest-analytics`, { method: 'POST' });
                  setIngestConflicts(res?.conflicts?.length ? res.conflicts : []);
                } catch (err) {
                  setDetailError(err instanceof Error ? err.message : 'Could not re-sync analytics.');
                }
              }}>
                <Sparkles size={13} /> Re-sync analytics
              </button>
            ) : null}
          </div>

          <ErrorBanner message={detailError} />

          {startNote ? (
            <div className="card" style={{ marginBottom: 14, padding: '10px 14px', fontSize: 12.5 }}>
              {startNote}
            </div>
          ) : null}

          <ProgressPipeline progress={task.progress} status={task.status} pendingStart={task.status === 'PENDING' && !task.firstRunAt} />
          {task.status === 'COMPLETED' && task.overview ? <TaskOverview overview={task.overview} /> : null}
          {task.status === 'FAILED' && task.error ? (
            <div className="card" style={{ marginBottom: 14, padding: '10px 14px', borderColor: 'var(--warn)' }}>
              <div className="strong" style={{ marginBottom: 4 }}>Extraction failed</div>
              <div style={{ fontSize: 12.5 }}>{task.error}</div>
            </div>
          ) : null}

          {ingestConflicts && ingestConflicts.length > 0 ? (
            <div className="card" style={{ marginBottom: 14, padding: '10px 14px', borderColor: 'var(--warn)' }}>
              <div className="strong" style={{ marginBottom: 6 }}>⚑ {ingestConflicts.length} overwrite conflict{ingestConflicts.length > 1 ? 's' : ''} — skipped, existing figures kept</div>
              {ingestConflicts.map((c, i) => (
                <div key={i} style={{ fontSize: 12.5, marginBottom: 4 }}>
                  <span className="strong">{c.entity}</span> · {c.metric} · {c.period}: stored <span className="mono">{c.existingValue}</span> ({c.existingDerivation}) vs new <span className="mono">{c.newValue}</span> — resolve manually in Analytics before re-sending.
                </div>
              ))}
            </div>
          ) : null}

          {reviewCount > 0 && task.status === 'COMPLETED' ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
              <button className={`btn btn-sm ${onlyReview ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setOnlyReview((v) => !v)}>
                {onlyReview ? 'Showing needs review only' : 'Only needs review'} ({reviewCount})
              </button>
              {onlyReview ? (
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{shownResults.length} of {results.length} values</span>
              ) : null}
            </div>
          ) : null}

          <div style={{ maxHeight: 480, overflowY: 'auto' }}>
            <table className="table">
              <thead><tr><th>Field</th><th>Document</th><th>Value</th><th>Confidence</th><th>Source</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {shownResults.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: 20, fontSize: 13, color: 'var(--text-muted)' }}>
                    {onlyReview ? 'Nothing needs review — every value is verified or resolved.' : 'No results yet.'}
                  </td></tr>
                ) : shownResults.map((r) => (
                  <tr key={r.id}>
                    <td className="strong">{r.field.label}</td>
                    <td style={{ fontSize: 12.5 }}>
                      <Link href={`/documents/${r.document.id}`} style={{ color: 'inherit' }}>{r.document.name}</Link>
                    </td>
                    <td className="mono" style={{ fontSize: 12.5 }}>
                      {r.value ?? '—'}
                      {r.value && r.scale?.appliedFrom && r.scale.appliedFrom !== 'none' ? (
                        <span className="badge badge-neutral" style={{ marginLeft: 6, fontSize: 10.5 }}
                          title={`Scale ×${r.scale.multiplier ?? 1} from ${r.scale.appliedFrom}${r.scale.provenance?.headerText ? `: "${r.scale.provenance.headerText}"` : ''}`}>
                          ×{r.scale.multiplier ?? 1} · {r.scale.appliedFrom}
                        </span>
                      ) : null}
                      {r.scale?.nonScalable ? (
                        <span className="badge badge-neutral" style={{ marginLeft: 6, fontSize: 10.5 }}
                          title={`Never scaled: ${r.scale.nonScalable}`}>{r.scale.nonScalable}</span>
                      ) : null}
                    </td>
                    <td><Confidence value={r.confidence} /></td>
                    <td style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {r.page ? `p.${r.page}` : r.sheet ? r.sheet : '—'}{r.cell ? ` · ${r.cell}` : ''}
                      {r.note ? (
                        <div style={{ fontSize: 10.5, color: 'var(--warning, #9a6700)', marginTop: 2, maxWidth: 230 }} title={r.note}>⚑ {r.note}</div>
                      ) : null}
                    </td>
                    <td>
                      {r.flagged && r.status === 'NEEDS_REVIEW' ? (
                        <span className="badge badge-warn" style={{ marginRight: 6 }} title={r.note ?? 'Flagged for review'}>flag</span>
                      ) : null}
                      <span className={`badge ${RESULT_STATUS[r.status]?.cls ?? 'badge-neutral'}`}>{RESULT_STATUS[r.status]?.label ?? r.status}</span>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {r.excerpt ? (
                        <button className="btn btn-ghost btn-sm" title="View evidence"
                          onClick={() => { setEditing({ ...r, value: r.value }); setEditValue(r.value ?? ''); }}>Evidence</button>
                      ) : null}
                      {canReview && r.status !== 'VERIFIED' ? (
                        <button className="btn btn-ghost btn-sm" style={{ color: 'var(--success)' }}
                          onClick={() => setReview(r, { status: 'VERIFIED' })}>Verify</button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Evidence / edit modal */}
      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing ? `${editing.field.label} — evidence` : ''} width={520}>
        {editing ? (
          <>
            <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              {editing.page ? <span className="badge badge-blue">Page {editing.page}</span> : null}
              {editing.sheet ? <span className="badge badge-blue">Sheet {editing.sheet}</span> : null}
              {editing.cell ? <span className="badge badge-neutral mono">{editing.cell}</span> : null}
              <Confidence value={editing.confidence} />
            </div>
            {editing.scale && (editing.scale.appliedFrom || editing.scale.flags.length || editing.scale.nonScalable) ? (
              <div className="card" style={{ padding: 12, background: 'var(--sunken)', boxShadow: 'none', fontSize: 12.5, marginBottom: 12 }}>
                <div className="strong" style={{ marginBottom: 4 }}>Unit scale</div>
                {editing.scale.appliedFrom && editing.scale.appliedFrom !== 'none' ? (
                  <div>×{editing.scale.multiplier ?? 1} applied from <span className="strong">{editing.scale.appliedFrom}</span>
                    {editing.scale.provenance?.headerText ? <> — “{editing.scale.provenance.headerText}”</> : null}
                    {editing.scale.provenance?.page != null ? <> (p.{editing.scale.provenance.page})</> : null}
                  </div>
                ) : <div>No scale applied{editing.scale.nonScalable ? ` — ${editing.scale.nonScalable} (never scaled)` : ''}.</div>}
                {editing.scale.flags.length ? (
                  <div style={{ color: 'var(--warn, #b45309)', marginTop: 4 }}>
                    {editing.scale.flags.map((f, i) => <div key={i}>⚠ {f}</div>)}
                  </div>
                ) : null}
              </div>
            ) : null}
            {editing.quote ? (
              <div style={{ marginBottom: 12 }}>
                <div className="strong" style={{ fontSize: 12.5, marginBottom: 4 }}>Exact quote — verified verbatim against the evidence</div>
                <div style={{ padding: '10px 12px', background: 'var(--sunken)', borderLeft: '3px solid var(--accent, #2563eb)', fontSize: 13, lineHeight: 1.6, fontStyle: 'italic', whiteSpace: 'pre-wrap' }}>
                  “{editing.quote}”
                </div>
              </div>
            ) : null}
            <div className="card" style={{ padding: 14, background: 'var(--sunken)', boxShadow: 'none', fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap', marginBottom: 14 }}>
              {editing.excerpt ?? 'No excerpt captured.'}
            </div>
            {canReview ? (
              <>
                <Field label="Corrected value (optional)">
                  <input className="input" value={editValue} onChange={(e) => setEditValue(e.target.value)} />
                </Field>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
                  <button className="btn btn-danger btn-sm" onClick={() => { setReview(editing, { status: 'REJECTED' }); setEditing(null); }}>Reject</button>
                  <button className="btn btn-secondary btn-sm" onClick={() => { setReview(editing, { value: editValue }); setEditing(null); }}>Save value</button>
                  <button className="btn btn-primary btn-sm" onClick={() => { setReview(editing, { value: editValue, status: 'VERIFIED' }); setEditing(null); }}>
                    Verify
                  </button>
                </div>
              </>
            ) : null}
          </>
        ) : null}
      </Modal>
    </Modal>
  );
}
