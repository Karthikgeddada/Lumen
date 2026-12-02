'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, Download, FileText } from 'lucide-react';
import { Spinner } from './ui';

// In-app viewer for the ORIGINAL file on the document page — opening the file,
// not the extraction. PDFs render page-complete in the browser's native
// viewer, images inline, spreadsheets as sheet-tabbed tables, Word documents
// as full-content HTML, plain text as text. Anything else falls back to a
// download. Extraction/processing lives in Extraction & Review.
type Kind = 'pdf' | 'image' | 'docx' | 'sheet' | 'text' | 'other';

function kindOf(name: string): Kind {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg', 'heic', 'avif'].includes(ext)) return 'image';
  if (ext === 'docx') return 'docx';
  if (['xlsx', 'xls', 'csv', 'xlsm'].includes(ext)) return 'sheet';
  if (['txt', 'md', 'log', 'json', 'xml'].includes(ext)) return 'text';
  return 'other';
}

interface SheetData {
  name: string;
  rows: string[][];
}

export default function FileViewer({ url, name }: { url: string; name: string }) {
  const kind = kindOf(name);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>(kind === 'pdf' || kind === 'image' ? 'ready' : 'loading');
  const [docHtml, setDocHtml] = useState('');
  const [sheets, setSheets] = useState<SheetData[]>([]);
  const [activeSheet, setActiveSheet] = useState(0);
  const [text, setText] = useState('');

  useEffect(() => {
    if (kind === 'pdf' || kind === 'image') return; // rendered directly from the URL
    let cancelled = false;
    setState('loading');
    (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (kind === 'docx') {
          // mammoth's browser build converts the docx body to clean HTML —
          // full content, in reading order. Word has no fixed pages.
          const buf = await res.arrayBuffer();
          /* eslint-disable-next-line @typescript-eslint/no-explicit-any */
          const mammoth: any = await import('mammoth/mammoth.browser');
          const out = await (mammoth.default ?? mammoth).convertToHtml({ arrayBuffer: buf });
          if (!cancelled) { setDocHtml(String(out.value ?? '')); setState('ready'); }
        } else if (kind === 'sheet') {
          const XLSX = await import('xlsx');
          const wb = XLSX.read(await res.arrayBuffer(), { type: 'array' });
          const list: SheetData[] = wb.SheetNames.slice(0, 15).map((n) => ({
            name: n,
            rows: XLSX.utils.sheet_to_json<string[]>(wb.Sheets[n], { header: 1, raw: false, defval: '' }).slice(0, 500) as string[][],
          }));
          if (!cancelled) { setSheets(list); setActiveSheet(0); setState('ready'); }
        } else if (kind === 'text') {
          const t = await res.text();
          if (!cancelled) { setText(t.slice(0, 200000)); setState('ready'); }
        }
      } catch {
        if (!cancelled) setState('error');
      }
    })();
    return () => { cancelled = true; };
  }, [url, kind]);

  const frame: React.CSSProperties = {
    width: '100%', height: '78vh', border: '1px solid var(--border)',
    borderRadius: 10, background: '#fff', display: 'block',
  };

  if (state === 'error') {
    return (
      <div style={{ padding: 28, textAlign: 'center' }}>
        <AlertTriangle size={20} color="var(--warning)" style={{ marginBottom: 8 }} />
        <div style={{ fontWeight: 600, fontSize: 13.5 }}>Could not load the file preview</div>
        <div style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '4px 0 12px' }}>
          The preview link may have expired. Download the file instead.
        </div>
        <a className="btn btn-secondary btn-sm" href={url} download={name}><Download size={14} /> Download file</a>
      </div>
    );
  }

  if (state === 'loading') {
    return (
      <div style={{ padding: 40, display: 'flex', justifyContent: 'center', gap: 10, alignItems: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
        <Spinner /> Opening file…
      </div>
    );
  }

  if (kind === 'pdf') {
    return <iframe src={url} style={frame} title={name} />;
  }

  if (kind === 'image') {
    return (
      <div style={{ border: '1px solid var(--border)', borderRadius: 10, background: '#fff', padding: 16, textAlign: 'center' }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt={name} style={{ maxWidth: '100%', maxHeight: '74vh', borderRadius: 6 }} />
      </div>
    );
  }

  if (kind === 'docx') {
    return (
      <div style={{
        border: '1px solid var(--border)', borderRadius: 10, background: '#fff',
        padding: '28px 36px', maxHeight: '78vh', overflowY: 'auto', fontSize: 14, lineHeight: 1.7,
      }}>
        <div className="docx-body" dangerouslySetInnerHTML={{ __html: docHtml }} />
      </div>
    );
  }

  if (kind === 'sheet') {
    const sheet = sheets[activeSheet];
    return (
      <div style={{ border: '1px solid var(--border)', borderRadius: 10, background: '#fff', overflow: 'hidden' }}>
        <div style={{ display: 'flex', gap: 2, flexWrap: 'wrap', padding: '8px 10px', borderBottom: '1px solid var(--border)', background: 'var(--sunken)' }}>
          {sheets.map((s, i) => (
            <button key={s.name} onClick={() => setActiveSheet(i)} style={{
              padding: '5px 12px', borderRadius: 6, fontSize: 12.5, cursor: 'pointer',
              background: i === activeSheet ? '#fff' : 'transparent',
              border: i === activeSheet ? '1px solid var(--border)' : '1px solid transparent',
              fontWeight: i === activeSheet ? 600 : 400, color: 'var(--text-primary)',
            }}>{s.name}</button>
          ))}
        </div>
        <div style={{ maxHeight: '70vh', overflow: 'auto' }}>
          {sheet && sheet.rows.length ? (
            <table className="table" style={{ minWidth: 400 }}>
              <tbody>
                {sheet.rows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci} style={ri === 0 ? { fontWeight: 600, position: 'sticky', top: 0, background: '#fff' } : { fontVariantNumeric: 'tabular-nums' }}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div style={{ padding: 24, fontSize: 13, color: 'var(--text-muted)' }}>This sheet is empty.</div>
          )}
          {sheet && sheet.rows.length >= 500 ? (
            <div style={{ padding: '8px 16px', fontSize: 12, color: 'var(--text-muted)', borderTop: '1px solid var(--border)' }}>
              Showing the first 500 rows — download for the full sheet.
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  if (kind === 'text') {
    return (
      <pre style={{
        border: '1px solid var(--border)', borderRadius: 10, background: '#fff',
        padding: 20, maxHeight: '78vh', overflow: 'auto', fontSize: 12.5, lineHeight: 1.6,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0,
      }}>{text}</pre>
    );
  }

  return (
    <div style={{ padding: 32, textAlign: 'center', border: '1px dashed var(--border)', borderRadius: 10 }}>
      <FileText size={22} color="var(--text-muted)" style={{ marginBottom: 10 }} />
      <div style={{ fontWeight: 600, fontSize: 13.5 }}>No in-app preview for this file type</div>
      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '4px 0 12px' }}>
        The file is stored exactly as uploaded — download to open it locally.
      </div>
      <a className="btn btn-secondary btn-sm" href={url} download={name}><Download size={14} /> Download file</a>
    </div>
  );
}
