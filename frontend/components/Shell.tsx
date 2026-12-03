'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import useSWR from 'swr';
import {
  LayoutGrid, Library, MessagesSquare, ClipboardCheck, FileSpreadsheet,
  LineChart, Settings, Search, Bell, ChevronsUpDown, Plus, LogOut,
  Check, FileText, PanelLeftClose, PanelLeftOpen, Scale, Gauge,
  Briefcase, FileBarChart, Upload,
} from 'lucide-react';
import { useAuth } from '../lib/auth';
import { useWorkspace } from '../lib/workspace';
import { api } from '../lib/api';
import { prefetchRoute } from '../lib/prefetch';
import { Avatar, timeAgo } from './ui';

interface SearchResults {
  documents: { id: string; name: string; fileType: string; status: string; pageCount: number | null }[];
  passages: { chunkId: string; documentId: string; documentName: string; page: number | null; sheet: string | null; headingPath: string[] | null; excerpt: string }[];
}

interface Notification {
  id: string; kind: string; title: string; body: string | null; link: string | null; readAt: string | null; createdAt: string;
}

function useOutsideClose(ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [ref, onClose]);
}

export function Shell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { user, signOut } = useAuth();
  const { workspace, workspaces, switchTo } = useWorkspace();

  const [wsMenu, setWsMenu] = useState(false);
  const [userMenu, setUserMenu] = useState(false);
  const [notifMenu, setNotifMenu] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(true);

  // Sidebar collapse — remembered across reloads. Read after mount so the
  // server-rendered HTML matches the first client paint.
  useEffect(() => {
    if (localStorage.getItem('lumen:sidebar') === 'closed') setSidebarOpen(false);
  }, []);
  const toggleSidebar = () => {
    setSidebarOpen((v) => {
      localStorage.setItem('lumen:sidebar', v ? 'closed' : 'open');
      return !v;
    });
  };

  const wsRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLDivElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);
  useOutsideClose(wsRef, () => setWsMenu(false));
  useOutsideClose(userRef, () => setUserMenu(false));
  useOutsideClose(notifRef, () => setNotifMenu(false));

  const { data: notifData, mutate: refetchNotifs } = useSWR(
    user ? '/api/notifications' : null,
    () => api<{ notifications: Notification[]; unreadCount: number }>('/api/notifications'),
    { refreshInterval: 30000 },
  );
  const unread = notifData?.unreadCount ?? 0;

  // ⌘K opens search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const nav = [
    { section: 'Overview', items: [{ href: '/dashboard', label: 'Dashboard', icon: LayoutGrid }] },
    {
      // Per the page spec: Borrowers is a landing page (opened from Portfolio
      // or the Data Room, never a sidebar item); Certificates is a tab pair
      // with Covenants (not a sidebar item); Reports is un-hidden now that it
      // exists.
      section: 'Monitoring',
      items: [
        { href: '/portfolio', label: 'Portfolio', icon: Briefcase },
        { href: '/covenants', label: 'Covenants', icon: Scale },
        { href: '/analytics', label: 'Analytics', icon: LineChart },
        { href: '/reports', label: 'Reports', icon: FileBarChart },
      ],
    },
    {
      section: 'Documents',
      items: [
        { href: '/library', label: 'Data Room', icon: Library },
        { href: '/extraction', label: 'Extraction & Review', icon: ClipboardCheck },
        { href: '/questionnaires', label: 'Questionnaires', icon: FileSpreadsheet },
      ],
    },
    {
      section: 'Tools',
      items: [
        { href: '/assistant', label: 'Assistant', icon: MessagesSquare },
        { href: '/quality', label: 'Data Quality', icon: Gauge },
      ],
    },
    { section: 'Manage', items: [{ href: '/settings', label: 'Settings', icon: Settings }] },
  ];

  async function markAllRead() {
    await api('/api/notifications/read', { method: 'POST', body: {} });
    refetchNotifs();
  }

  return (
    <div className={`shell ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
      <aside className="sidebar">
        <div className="sidebar-inner">
        <div className="sidebar-brand">
          <span className="mark">L</span> Lumen
        </div>

        {/* Workspace switcher */}
        <div ref={wsRef} style={{ position: 'relative', padding: '0 4px' }}>
          <button className="ws-switch" style={{ width: '100%' }} onClick={() => setWsMenu((v) => !v)}>
            <span style={{
              width: 20, height: 20, borderRadius: 6, flexShrink: 0,
              background: 'var(--graphite)', color: '#fff', fontSize: 10, fontWeight: 700,
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            }}>
              {workspace?.workspace.name?.[0]?.toUpperCase() ?? '+'}
            </span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textAlign: 'left' }}>
              {workspace?.workspace.name ?? 'No workspace'}
            </span>
            <ChevronsUpDown size={13} color="var(--text-muted)" />
          </button>
          {wsMenu ? (
            <div className="card menu" style={{ position: 'absolute', top: 40, left: 4, right: 4, zIndex: 60, padding: 5, boxShadow: 'var(--shadow-3)' }}>
              {workspaces.map((m) => (
                <button key={m.workspace.id} className="nav-item" style={{ width: '100%', border: 'none', background: 'transparent', cursor: 'pointer' }}
                  onClick={() => { switchTo(m.workspace.id); setWsMenu(false); }}>
                  <span style={{
                    width: 18, height: 18, borderRadius: 5, flexShrink: 0,
                    background: 'var(--sunken)', color: 'var(--text-secondary)', fontSize: 9, fontWeight: 700,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  }}>{m.workspace.name[0]?.toUpperCase()}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.workspace.name}</span>
                  {m.workspace.id === workspace?.workspace.id ? <Check size={13} color="var(--blue)" style={{ marginLeft: 'auto' }} /> : null}
                </button>
              ))}
              <div style={{ borderTop: '1px solid var(--border)', margin: '4px 0' }} />
              <Link href="/onboarding?create=1" className="nav-item" onClick={() => setWsMenu(false)}>
                <Plus size={14} /> Create workspace
              </Link>
            </div>
          ) : null}
        </div>

        {/* Nav scrolls on its own when items exceed the viewport height;
            brand, workspace switcher, and footer stay fixed. */}
        <nav className="sidebar-nav" aria-label="Main navigation">
        {nav.map((group) => (
          <div className="nav-section" key={group.section}>
            <div className="nav-label">{group.section}</div>
            {group.items.map((item) => {
              const active = pathname === item.href || pathname.startsWith(item.href + '/');
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={`nav-item ${active ? 'active' : ''}`}
                  onMouseEnter={() => prefetchRoute(item.href, workspace?.workspace.id)}
                  onTouchStart={() => prefetchRoute(item.href, workspace?.workspace.id)}
                >
                  <item.icon size={15.5} strokeWidth={1.9} /> {item.label}
                </Link>
              );
            })}
          </div>
        ))}
        </nav>

        <div className="sidebar-foot">
          <Link
            href="/library?upload=1"
            className="nav-item"
            onMouseEnter={() => prefetchRoute('/library', workspace?.workspace.id)}
            onTouchStart={() => prefetchRoute('/library', workspace?.workspace.id)}
          >
            <Plus size={15.5} strokeWidth={1.9} /> Upload document
          </Link>
        </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <button
            className="btn btn-ghost btn-sm"
            style={{ padding: '0 7px' }}
            onClick={toggleSidebar}
            aria-label={sidebarOpen ? 'Close sidebar' : 'Open sidebar'}
            title={sidebarOpen ? 'Close sidebar' : 'Open sidebar'}
          >
            {sidebarOpen ? <PanelLeftClose size={16} strokeWidth={1.9} /> : <PanelLeftOpen size={16} strokeWidth={1.9} />}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => setSearchOpen(true)} style={{ gap: 8, color: 'var(--text-muted)', width: 220, justifyContent: 'flex-start' }}>
            <Search size={14} /> Search or jump to…
            <span className="mono" style={{ marginLeft: 'auto', fontSize: 10.5, opacity: 0.7 }}>⌘K</span>
          </button>

          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
            {/* Notifications */}
            <div ref={notifRef} style={{ position: 'relative' }}>
              <button className="btn btn-ghost btn-sm" style={{ padding: '0 8px' }} onClick={() => setNotifMenu((v) => !v)} aria-label="Notifications">
                <Bell size={16} strokeWidth={1.9} />
                {unread > 0 ? (
                  <span style={{
                    position: 'absolute', top: 2, right: 2, minWidth: 14, height: 14,
                    background: 'var(--error)', color: '#fff', borderRadius: 999,
                    fontSize: 9, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 3px',
                  }}>{unread > 9 ? '9+' : unread}</span>
                ) : null}
              </button>
              {notifMenu ? (
                <div className="card menu" style={{ position: 'absolute', right: 0, top: 40, width: 320, zIndex: 60, boxShadow: 'var(--shadow-3)' }}>
                  <div className="card-header">
                    <div className="card-title">Notifications</div>
                    {unread > 0 ? <button className="btn btn-ghost btn-sm" onClick={markAllRead}>Mark all read</button> : null}
                  </div>
                  <div style={{ maxHeight: 360, overflowY: 'auto' }}>
                    {(notifData?.notifications ?? []).length === 0 ? (
                      <div style={{ padding: '28px 20px', fontSize: 13, color: 'var(--text-muted)', textAlign: 'center' }}>No notifications yet.</div>
                    ) : (
                      notifData!.notifications.map((n) => (
                        <Link key={n.id} href={n.link ?? '#'} onClick={() => setNotifMenu(false)} style={{
                          display: 'block', padding: '12px 18px', borderBottom: '1px solid var(--border)', textDecoration: 'none',
                          background: n.readAt ? 'transparent' : 'rgba(0,113,227,0.03)',
                        }}>
                          <div style={{ fontSize: 13, fontWeight: 540, color: 'var(--text-primary)' }}>{n.title}</div>
                          {n.body ? <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{n.body}</div> : null}
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>{timeAgo(n.createdAt)}</div>
                        </Link>
                      ))
                    )}
                  </div>
                </div>
              ) : null}
            </div>

            {/* User menu */}
            <div ref={userRef} style={{ position: 'relative' }}>
              <button onClick={() => setUserMenu((v) => !v)} style={{
                display: 'flex', alignItems: 'center', gap: 7, background: 'transparent', border: 'none', cursor: 'pointer', padding: 2,
              }} aria-label="Account menu">
                {user ? <Avatar first={user.firstName} last={user.lastName} /> : null}
              </button>
              {userMenu ? (
                <div className="card menu" style={{ position: 'absolute', right: 0, top: 40, width: 230, zIndex: 60, padding: 5, boxShadow: 'var(--shadow-3)' }}>
                  <div style={{ padding: '9px 10px', borderBottom: '1px solid var(--border)', marginBottom: 4 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{user?.firstName} {user?.lastName}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis' }}>{user?.email}</div>
                  </div>
                  <Link href="/settings" className="nav-item" onClick={() => setUserMenu(false)}>
                    <Settings size={14} /> Settings
                  </Link>
                  <button className="nav-item" style={{ width: '100%', border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'left' }} onClick={() => signOut()}>
                    <LogOut size={14} /> Sign out
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </header>

        {children}
      </div>

      {/* Command palette — search + jump */}
      {searchOpen ? (
        <CommandPalette workspaceId={workspace?.workspace.id} onClose={() => setSearchOpen(false)} query={query} setQuery={setQuery} />
      ) : null}
    </div>
  );
}

interface PaletteItem {
  key: string;
  group: string;
  label: string;
  sub?: string | null;
  icon: ReactNode;
  hint?: string | null;
  run: () => void;
}

/* Cmd/Ctrl+K — the one place to go anywhere, find any document, or run
   a common action. Keyboard-first: arrows navigate, Enter opens, esc
   closes. Document and passage results come from the same search API
   the old modal used — nothing is invented here. */
function CommandPalette({ workspaceId, onClose, query, setQuery }: {
  workspaceId?: string; onClose: () => void; query: string; setQuery: (q: string) => void;
}) {
  const router = useRouter();
  const [sel, setSel] = useState(0);

  const { data } = useSWR(
    workspaceId && query.trim().length >= 2
      ? `/api/workspaces/${workspaceId}/search?q=${encodeURIComponent(query)}`
      : null,
    (key: string) => api<SearchResults>(key),
    { keepPreviousData: true },
  );

  // Every page and two common actions — filtered by the query like
  // everything else, and shown even before typing begins.
  const navActions: PaletteItem[] = [
    { key: 'go-dashboard', group: 'Go to', label: 'Dashboard', icon: <LayoutGrid size={15} />, run: () => router.push('/dashboard') },
    { key: 'go-portfolio', group: 'Go to', label: 'Portfolio', icon: <Briefcase size={15} />, run: () => router.push('/portfolio') },
    { key: 'go-covenants', group: 'Go to', label: 'Covenants', icon: <Scale size={15} />, run: () => router.push('/covenants') },
    { key: 'go-analytics', group: 'Go to', label: 'Analytics', icon: <LineChart size={15} />, run: () => router.push('/analytics') },
    { key: 'go-reports', group: 'Go to', label: 'Reports', icon: <FileBarChart size={15} />, run: () => router.push('/reports') },
    { key: 'go-library', group: 'Go to', label: 'Data Room', icon: <Library size={15} />, run: () => router.push('/library') },
    { key: 'go-extraction', group: 'Go to', label: 'Extraction & Review', icon: <ClipboardCheck size={15} />, run: () => router.push('/extraction') },
    { key: 'go-questionnaires', group: 'Go to', label: 'Questionnaires', icon: <FileSpreadsheet size={15} />, run: () => router.push('/questionnaires') },
    { key: 'go-assistant', group: 'Go to', label: 'Assistant', icon: <MessagesSquare size={15} />, run: () => router.push('/assistant') },
    { key: 'go-quality', group: 'Go to', label: 'Data Quality', icon: <Gauge size={15} />, run: () => router.push('/quality') },
    { key: 'go-settings', group: 'Go to', label: 'Settings', icon: <Settings size={15} />, run: () => router.push('/settings') },
    { key: 'act-upload', group: 'Actions', label: 'Upload a document', icon: <Upload size={15} />, run: () => router.push('/library?upload=1') },
    { key: 'act-workspace', group: 'Actions', label: 'Create a workspace', icon: <Plus size={15} />, run: () => router.push('/onboarding?create=1') },
  ];

  const q = query.trim().toLowerCase();
  const actions = q.length === 0 ? navActions : navActions.filter((i) => i.label.toLowerCase().includes(q));

  const documents: PaletteItem[] = (data?.documents ?? []).map((d) => ({
    key: d.id, group: 'Documents', label: d.name, sub: null,
    icon: <FileText size={15} color="var(--text-muted)" />,
    hint: d.pageCount ? `${d.pageCount} pp` : 'sheet',
    run: () => router.push(`/documents/${d.id}`),
  }));
  const passages: PaletteItem[] = (data?.passages ?? []).map((p) => ({
    key: p.chunkId, group: 'Passages',
    label: `${p.documentName} · ${p.page ? `p. ${p.page}` : p.sheet ? `sheet “${p.sheet}”` : 'text'}`,
    sub: p.excerpt,
    icon: <FileText size={15} color="var(--blue)" style={{ marginTop: 2 }} />,
    run: () => router.push(`/documents/${p.documentId}`),
  }));

  const items = [...actions, ...documents, ...passages];

  // New results → reset the cursor to the top.
  useEffect(() => { setSel(0); }, [query, data]);

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSel((s) => Math.min(s + 1, Math.max(items.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSel((s) => Math.max(s - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const it = items[sel];
      if (it) { onClose(); it.run(); }
    } else if (e.key === 'Escape') {
      onClose();
    }
  };

  let lastGroup = '';
  return (
    <div className="modal-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ maxWidth: 560, padding: 0 }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '14px 18px', borderBottom: '1px solid var(--border)' }}>
          <Search size={16} color="var(--text-muted)" />
          <input
            autoFocus
            onKeyDown={onKey}
            className="input" style={{ border: 'none', boxShadow: 'none', background: 'transparent', fontSize: 15 }}
            placeholder="Search documents and passages, or jump to a page…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Command palette"
          />
          <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', flexShrink: 0 }}>esc</span>
        </div>
        <div style={{ maxHeight: 440, overflowY: 'auto', padding: 8 }}>
          {q.length >= 2 && !data ? (
            <div style={{ padding: 24, display: 'flex', justifyContent: 'center' }}><div className="spinner" /></div>
          ) : null}
          {items.length === 0 ? (
            q.length >= 2 ? (
              <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                No matches in this workspace.
              </div>
            ) : (
              <div style={{ padding: 24, textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                Nothing to show yet.
              </div>
            )
          ) : null}
          {items.map((it, i) => {
            const header = it.group !== lastGroup ? it.group : null;
            lastGroup = it.group;
            return (
              <div key={it.key}>
                {header ? <div className="nav-label" style={{ margin: '8px 4px 4px' }}>{header}</div> : null}
                <button
                  className={`nav-item ${i === sel ? 'cmdk-sel' : ''}`}
                  style={{
                    width: '100%', border: 'none', background: 'transparent', cursor: 'pointer',
                    alignItems: it.sub ? 'flex-start' : 'center',
                    ...(it.sub ? { padding: '10px 9px' } : null),
                  }}
                  onMouseEnter={() => setSel(i)}
                  onClick={() => { onClose(); it.run(); }}
                >
                  {it.icon}
                  <span style={{ flex: 1, textAlign: 'left', minWidth: 0 }}>
                    <span
                      style={{
                        display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                        fontSize: it.sub ? 12.5 : undefined, fontWeight: it.sub ? 590 : undefined,
                      }}
                    >{it.label}</span>
                    {it.sub ? (
                      <span style={{ display: 'block', fontSize: 12, color: 'var(--text-secondary)', marginTop: 3, lineHeight: 1.45 }}>{it.sub}</span>
                    ) : null}
                  </span>
                  {it.hint ? <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>{it.hint}</span> : null}
                </button>
              </div>
            );
          })}
        </div>
        <div style={{ borderTop: '1px solid var(--border)', padding: '8px 18px', fontSize: 11, color: 'var(--text-muted)', display: 'flex', gap: 14 }}>
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span>esc close</span>
        </div>
      </div>
    </div>
  );
}
